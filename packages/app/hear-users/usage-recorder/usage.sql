-- The one table. Runs as it is on PostgreSQL and SQLite; put it in a new migration of the product.
-- A row is one event, or, once it is old, one day's total of the same thing (daily = 1).
create table usage_event (
  id text primary key,
  scope text not null,           -- the tenant, '' in a product that has only one
  person text,                   -- from the server's session; null: signed out
  role text not null,            -- from the server's session, as it was that day
  app text not null,
  kind text not null check (kind in ('page', 'press')),
  page text not null check (length(page) between 1 and 160),
  from_page text check (length(from_page) between 1 and 160),
  control text check (length(control) between 1 and 40),
  width text not null check (width in ('phone', 'tablet', 'desktop')),
  times integer not null check (times > 0),
  at_ms bigint not null,         -- milliseconds, UTC
  daily integer not null check (daily in (0, 1))
);
create index usage_event_scope_time on usage_event (scope, at_ms);
create index usage_event_old on usage_event (at_ms) where daily = 0;
