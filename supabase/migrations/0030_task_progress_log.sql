-- How far a task got on each day it was worked on (one row per task per day).
create table if not exists task_log (
  task_id bigint not null references tasks (id) on delete cascade,
  done_on date not null,
  from_pct smallint not null check (from_pct between 0 and 100),
  to_pct smallint not null check (to_pct between 0 and 100),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  primary key (task_id, done_on)
);
create index if not exists task_log_day_idx on task_log (done_on);
alter table task_log enable row level security;
drop policy if exists "owner only" on task_log;
create policy "owner only" on task_log for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on task_log from anon;
