-- Monthly spending limits: one per expense category, plus an overall one (category = '*').
-- The same limit applies to every month until it is changed.
create table if not exists expense_budgets (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  category text not null check (length(category) between 1 and 40),
  amount numeric(14,2) not null check (amount > 0),
  primary key (user_id, category)
);
alter table expense_budgets enable row level security;
drop policy if exists "owner only" on expense_budgets;
create policy "owner only" on expense_budgets for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on expense_budgets from anon;
