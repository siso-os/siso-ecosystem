-- Approvals on SQLite 3.42 or newer: the rules of approvals.pg.sql. Run it at every start, in a transaction.
-- SQLite has no roles: whatever can open the file can remove these triggers, so here they stop mistakes, not attackers.
create table if not exists approval_proposal (
  id text primary key not null check (id <> ''),
  scope text not null check (scope <> ''),
  kind text not null check (kind <> ''),
  subject text not null check (subject <> ''),
  version integer not null check (version >= 1),
  digest text not null check (length(digest) = 64 and digest not glob '*[^0-9a-f]*'),
  for_person text,
  amount_minor integer check (amount_minor between 0 and 9007199254740991),
  currency text check (currency glob '[A-Z][A-Z][A-Z]'),
  body text not null,
  proposer text not null check (proposer <> ''),
  proposer_human integer not null check (proposer_human in (0, 1)),
  needs integer not null check (needs >= 0),
  ttl_ms integer not null check (ttl_ms > 0),
  at integer not null default (cast(unixepoch('subsec') * 1000 as integer)),
  unique (scope, kind, subject, version),
  unique (id, scope),
  check ((amount_minor is null) = (currency is null))
) strict;
create table if not exists approval_decision (
  scope text not null,
  proposal_id text not null,
  actor text not null check (actor <> ''),
  actor_human integer not null check (actor_human in (0, 1)),
  verdict text not null check (verdict in ('approve', 'reject', 'withdraw')),
  reason text,
  at integer not null default (cast(unixepoch('subsec') * 1000 as integer)),
  primary key (proposal_id, actor, verdict),
  foreign key (scope, proposal_id) references approval_proposal (scope, id)
) strict;
create table if not exists approval_start (
  scope text not null,
  proposal_id text primary key not null,
  actor text not null check (actor <> ''),
  at integer not null default (cast(unixepoch('subsec') * 1000 as integer)),
  foreign key (scope, proposal_id) references approval_proposal (scope, id)
) strict;
create table if not exists approval_finish (
  scope text not null,
  proposal_id text primary key not null references approval_start (proposal_id),
  ok integer not null check (ok in (0, 1)),
  result text not null,
  at integer not null default (cast(unixepoch('subsec') * 1000 as integer)),
  foreign key (scope, proposal_id) references approval_proposal (scope, id)
) strict;

drop view if exists approval_state;
create view approval_state as
select p.id, p.scope, p.kind, p.subject, p.version, p.digest, p.for_person, p.amount_minor, p.currency, p.body, p.proposer,
  case p.proposer_human when 1 then 'yes' else 'no' end as proposer_human, p.needs, p.at, f.result,
  (select json_group_array(d.actor order by d.actor) from approval_decision d where d.proposal_id = p.id and d.verdict = 'approve') as approvers,
  case
    when f.ok = 1 then 'done'
    when f.ok = 0 then 'failed'
    when s.proposal_id is not null then 'started'
    when exists (select 1 from approval_decision d where d.proposal_id = p.id and d.verdict = 'withdraw') then 'withdrawn'
    when exists (select 1 from approval_decision d where d.proposal_id = p.id and d.verdict = 'reject') then 'rejected'
    when exists (select 1 from approval_proposal n where (n.scope, n.kind, n.subject) = (p.scope, p.kind, p.subject) and n.version > p.version) then 'replaced'
    when p.at + p.ttl_ms <= cast(unixepoch('subsec') * 1000 as integer) then 'expired'
    when (select count(*) from approval_decision d where d.proposal_id = p.id and d.verdict = 'approve') >= p.needs then 'approved'
    else 'waiting'
  end as state
from approval_proposal p
left join approval_start s on s.proposal_id = p.id
left join approval_finish f on f.proposal_id = p.id;

drop trigger if exists approval_proposal_rules;
create trigger approval_proposal_rules before insert on approval_proposal begin
  select raise(abort, 'APPROVAL_RACE: it moved while you were reading it; read it again')
    where exists (select 1 from approval_proposal p where p.id = new.id) or new.version <> 1 + coalesce(
      (select max(p.version) from approval_proposal p where (p.scope, p.kind, p.subject) = (new.scope, new.kind, new.subject)), 0);
  select raise(abort, 'APPROVAL_UNFINISHED: it was started and nobody said how it went')
    where exists (select 1 from approval_state s where (s.scope, s.kind, s.subject) = (new.scope, new.kind, new.subject) and s.state = 'started');
  select raise(abort, 'APPROVAL_HUMAN: a person must approve what an agent proposes') where new.needs = 0 and new.proposer_human = 0;
end;
drop trigger if exists approval_decision_rules;
create trigger approval_decision_rules before insert on approval_decision begin
  select raise(abort, 'APPROVAL_UNKNOWN: there is no such proposal')
    where not exists (select 1 from approval_proposal p where p.scope = new.scope and p.id = new.proposal_id);
  select raise(abort, 'APPROVAL_CLOSED: it can no longer be decided')
    where (select s.state from approval_state s where s.id = new.proposal_id) not in ('waiting', 'approved');
  select raise(abort, 'APPROVAL_NOT_ALLOWED: only the proposer can withdraw it')
    where new.verdict = 'withdraw' and new.actor <> (select p.proposer from approval_proposal p where p.id = new.proposal_id);
  select raise(abort, 'APPROVAL_REASON: say why it is rejected') where new.verdict = 'reject' and coalesce(trim(new.reason), '') = '';
  select raise(abort, 'APPROVAL_HUMAN: only a person can approve') where new.verdict = 'approve' and new.actor_human = 0;
  select raise(abort, 'APPROVAL_SELF: they proposed it or gain from it')
    where new.verdict = 'approve' and exists (select 1 from approval_proposal p where p.id = new.proposal_id and new.actor in (p.proposer, coalesce(p.for_person, p.proposer)));
  select raise(abort, 'APPROVAL_RACE: they already said so')
    where exists (select 1 from approval_decision d where (d.proposal_id, d.actor, d.verdict) = (new.proposal_id, new.actor, new.verdict));
end;
drop trigger if exists approval_start_rules;
create trigger approval_start_rules before insert on approval_start begin
  select raise(abort, 'APPROVAL_UNKNOWN: there is no such proposal')
    where not exists (select 1 from approval_proposal p where p.scope = new.scope and p.id = new.proposal_id);
  select raise(abort, 'APPROVAL_NOT_READY: it is not approved, or it already started')
    where (select s.state from approval_state s where s.id = new.proposal_id) <> 'approved';
end;
drop trigger if exists approval_finish_rules;
create trigger approval_finish_rules before insert on approval_finish begin
  select raise(abort, 'APPROVAL_UNKNOWN: there is no such proposal')
    where not exists (select 1 from approval_proposal p where p.scope = new.scope and p.id = new.proposal_id);
  select raise(abort, 'APPROVAL_CLOSED: it is not under way')
    where (select s.state from approval_state s where s.id = new.proposal_id) <> 'started';
end;

create trigger if not exists approval_proposal_no_update before update on approval_proposal begin select raise(abort, 'APPROVAL_FIXED: history; add a fact instead'); end;
create trigger if not exists approval_proposal_no_delete before delete on approval_proposal begin select raise(abort, 'APPROVAL_FIXED: history; add a fact instead'); end;
create trigger if not exists approval_decision_no_update before update on approval_decision begin select raise(abort, 'APPROVAL_FIXED: history; add a fact instead'); end;
create trigger if not exists approval_decision_no_delete before delete on approval_decision begin select raise(abort, 'APPROVAL_FIXED: history; add a fact instead'); end;
create trigger if not exists approval_start_no_update before update on approval_start begin select raise(abort, 'APPROVAL_FIXED: history; add a fact instead'); end;
create trigger if not exists approval_start_no_delete before delete on approval_start begin select raise(abort, 'APPROVAL_FIXED: history; add a fact instead'); end;
create trigger if not exists approval_finish_no_update before update on approval_finish begin select raise(abort, 'APPROVAL_FIXED: history; add a fact instead'); end;
create trigger if not exists approval_finish_no_delete before delete on approval_finish begin select raise(abort, 'APPROVAL_FIXED: history; add a fact instead'); end;
