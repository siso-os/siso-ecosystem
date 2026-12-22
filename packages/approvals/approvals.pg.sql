-- Approvals on PostgreSQL 15 or newer. Run it in the schema that should own the tables; run it again to upgrade.
-- Rules live here, not in the app, so a raw INSERT meets them too. Give the app role SELECT and INSERT and nothing else;
-- give an agent's role no INSERT on approval_decision. With row-level security, use `scope` as the tenant column.
create table if not exists approval_proposal (
  id text primary key check (id <> ''),
  scope text not null check (scope <> ''),
  kind text not null check (kind <> ''),
  subject text not null check (subject <> ''),
  version integer not null check (version >= 1),
  digest text not null check (digest ~ '^[0-9a-f]{64}$'),
  for_person text,
  amount_minor bigint check (amount_minor between 0 and 9007199254740991),
  currency text check (currency ~ '^[A-Z]{3}$'),
  body text not null,
  proposer text not null check (proposer <> ''),
  proposer_human integer not null check (proposer_human in (0, 1)),
  needs integer not null check (needs >= 0),
  ttl_ms bigint not null check (ttl_ms > 0),
  at timestamptz not null default clock_timestamp(),
  unique (scope, kind, subject, version),
  unique (id, scope), -- id first: with scope first, PostgreSQL may read a tenant's whole history to find one subject
  check ((amount_minor is null) = (currency is null))
);
create table if not exists approval_decision (
  scope text not null,
  proposal_id text not null,
  actor text not null check (actor <> ''),
  actor_human integer not null check (actor_human in (0, 1)),
  verdict text not null check (verdict in ('approve', 'reject', 'withdraw')),
  reason text,
  at timestamptz not null default clock_timestamp(),
  primary key (proposal_id, actor, verdict),
  foreign key (scope, proposal_id) references approval_proposal (scope, id)
);
create table if not exists approval_start (
  scope text not null,
  proposal_id text primary key,
  actor text not null check (actor <> ''),
  at timestamptz not null default clock_timestamp(),
  unique (scope, proposal_id),
  foreign key (scope, proposal_id) references approval_proposal (scope, id)
);
create table if not exists approval_finish (
  scope text not null,
  proposal_id text primary key,
  ok integer not null check (ok in (0, 1)),
  result text not null,
  at timestamptz not null default clock_timestamp(),
  foreign key (scope, proposal_id) references approval_start (scope, proposal_id)
);

-- Where each proposal stands. The first line that fits wins.
create or replace view approval_state with (security_invoker = true) as
select p.id, p.scope, p.kind, p.subject, p.version, p.digest, p.for_person, p.amount_minor, p.currency, p.body, p.proposer,
  case p.proposer_human when 1 then 'yes' else 'no' end as proposer_human, p.needs, p.at, f.result,
  coalesce((select json_agg(d.actor order by d.actor)::text from approval_decision d where d.proposal_id = p.id and d.verdict = 'approve'), '[]') as approvers,
  case
    when f.ok = 1 then 'done'
    when f.ok = 0 then 'failed'
    when s.proposal_id is not null then 'started'
    when exists (select 1 from approval_decision d where d.proposal_id = p.id and d.verdict = 'withdraw') then 'withdrawn'
    when exists (select 1 from approval_decision d where d.proposal_id = p.id and d.verdict = 'reject') then 'rejected'
    when exists (select 1 from approval_proposal n where (n.scope, n.kind, n.subject) = (p.scope, p.kind, p.subject) and n.version > p.version) then 'replaced'
    when p.at + p.ttl_ms * interval '1 millisecond' <= clock_timestamp() then 'expired'
    when (select count(*) from approval_decision d where d.proposal_id = p.id and d.verdict = 'approve') >= p.needs then 'approved'
    else 'waiting'
  end as state
from approval_proposal p
left join approval_start s on s.proposal_id = p.id
left join approval_finish f on f.proposal_id = p.id;

-- One queue per subject. The rules below read the state after they hold it, so they see what the last holder committed;
-- a repeatable-read snapshot would not, so it is refused. Subjects share 1,024 queues: a transaction that approves ten
-- thousand things must not use up the lock table the whole server shares, and now and then one waits for a stranger.
create or replace function approval_queue(scope text, kind text, subject text) returns void language plpgsql as $$
begin
  if current_setting('transaction_isolation') not in ('read committed', 'read uncommitted') then
    raise exception 'APPROVAL_ISOLATION: approvals need a read committed transaction, not %', current_setting('transaction_isolation');
  end if;
  perform pg_advisory_xact_lock(hashtext('approval'), (hashtextextended(jsonb_build_array(scope, kind, subject)::text, 0) & 1023)::int);
end $$;

create or replace function approval_proposal_rules() returns trigger language plpgsql as $$
declare last record;
begin
  perform approval_queue(new.scope, new.kind, new.subject);
  new.at := clock_timestamp();
  select s.version, s.state into last from approval_state s where (s.scope, s.kind, s.subject) = (new.scope, new.kind, new.subject) order by s.version desc limit 1;
  if new.version <> coalesce(last.version, 0) + 1 then raise exception 'APPROVAL_RACE: % moved while you were reading it; read it again', new.subject; end if;
  if last.state = 'started' then raise exception 'APPROVAL_UNFINISHED: % was started and nobody said how it went', new.subject; end if;
  if new.needs = 0 and new.proposer_human = 0 then raise exception 'APPROVAL_HUMAN: a person must approve what an agent proposes'; end if;
  return new;
end $$;

create or replace function approval_decision_rules() returns trigger language plpgsql as $$
declare p record;
begin
  select * into p from approval_proposal x where x.scope = new.scope and x.id = new.proposal_id;
  if not found then raise exception 'APPROVAL_UNKNOWN: there is no proposal %', new.proposal_id; end if;
  perform approval_queue(p.scope, p.kind, p.subject);
  new.at := clock_timestamp();
  select s.state into p.kind from approval_state s where s.id = new.proposal_id;
  if p.kind not in ('waiting', 'approved') then raise exception 'APPROVAL_CLOSED: % is %', new.proposal_id, p.kind; end if;
  if new.verdict = 'withdraw' then
    if new.actor <> p.proposer then raise exception 'APPROVAL_NOT_ALLOWED: only % can withdraw it', p.proposer; end if;
    return new;
  end if;
  if new.verdict = 'reject' and coalesce(trim(new.reason), '') = '' then raise exception 'APPROVAL_REASON: say why it is rejected'; end if;
  if new.verdict = 'approve' then
    if new.actor_human = 0 then raise exception 'APPROVAL_HUMAN: only a person can approve'; end if;
    if new.actor in (p.proposer, coalesce(p.for_person, p.proposer)) then raise exception 'APPROVAL_SELF: % proposed it or gains from it', new.actor; end if;
  end if;
  if exists (select 1 from approval_decision d where (d.proposal_id, d.actor, d.verdict) = (new.proposal_id, new.actor, new.verdict)) then
    raise exception 'APPROVAL_RACE: % already said so', new.actor;
  end if;
  return new;
end $$;

create or replace function approval_start_rules() returns trigger language plpgsql as $$
declare p record; stands text;
begin
  select * into p from approval_proposal x where x.scope = new.scope and x.id = new.proposal_id;
  if not found then raise exception 'APPROVAL_UNKNOWN: there is no proposal %', new.proposal_id; end if;
  perform approval_queue(p.scope, p.kind, p.subject);
  new.at := clock_timestamp();
  select s.state into stands from approval_state s where s.id = new.proposal_id;
  if stands <> 'approved' then raise exception 'APPROVAL_NOT_READY: % is %', new.proposal_id, stands; end if;
  return new;
end $$;

create or replace function approval_finish_rules() returns trigger language plpgsql as $$
declare p record; stands text;
begin
  select * into p from approval_proposal x where x.scope = new.scope and x.id = new.proposal_id;
  if not found then raise exception 'APPROVAL_UNKNOWN: there is no proposal %', new.proposal_id; end if;
  perform approval_queue(p.scope, p.kind, p.subject);
  new.at := clock_timestamp();
  select s.state into stands from approval_state s where s.id = new.proposal_id;
  if stands <> 'started' then raise exception 'APPROVAL_CLOSED: % is %', new.proposal_id, stands; end if;
  return new;
end $$;

create or replace function approval_never_changes() returns trigger language plpgsql as $$
begin raise exception 'APPROVAL_FIXED: % is history; add a fact instead of a %', tg_table_name, lower(tg_op); end $$;

do $$
declare t text; f text;
begin
  foreach t in array array['proposal', 'decision', 'start', 'finish'] loop
    execute format('create or replace trigger rules before insert on approval_%s for each row execute function approval_%s_rules()', t, t);
    execute format('create or replace trigger fixed before update or delete or truncate on approval_%s for each statement execute function approval_never_changes()', t);
    execute format('alter table approval_%s enable always trigger rules, enable always trigger fixed', t);
  end loop;
  -- A role that can create temporary tables must not be able to put its own approval_state in front of the real one.
  for f in select p.oid::regprocedure::text from pg_proc p where p.pronamespace = current_schema()::regnamespace and p.proname like 'approval\_%' loop
    execute format('alter function %s set search_path = %I, pg_temp', f, current_schema());
  end loop;
end $$;
