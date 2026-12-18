-- Stocks: the buys and sells you enter by hand, and a watchlist. Prices are not stored;
-- the page fetches them through the "quotes" edge function.
create table if not exists stock_trades (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  symbol text not null check (length(symbol) between 1 and 20),      -- Yahoo-style: 005930.KS, AAPL
  side text not null check (side in ('buy', 'sell')),
  qty numeric(18,6) not null check (qty > 0),
  price numeric(18,4) not null check (price >= 0),                   -- per share, in the stock's own currency
  fee numeric(14,2) not null default 0 check (fee >= 0),
  traded_on date not null,
  note text,
  created_at timestamptz default now()
);
create index if not exists stock_trades_user_idx on stock_trades (user_id, symbol, traded_on);
alter table stock_trades enable row level security;
drop policy if exists "owner only" on stock_trades;
create policy "owner only" on stock_trades for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on stock_trades from anon;

create table if not exists stock_watch (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  symbol text not null check (length(symbol) between 1 and 20),
  target_price numeric(18,4) check (target_price > 0),
  target_dir text not null default 'below' check (target_dir in ('below', 'above')),
  note text,
  created_at timestamptz default now(),
  primary key (user_id, symbol)
);
alter table stock_watch enable row level security;
drop policy if exists "owner only" on stock_watch;
create policy "owner only" on stock_watch for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on stock_watch from anon;
