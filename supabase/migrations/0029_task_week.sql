-- Tasks: "this week" list. week_of = the Sunday of the week the task was sent to; NULL = not on a week list.
-- With period_start NULL it waits in the week list (older weeks roll forward on screen).
alter table tasks add column if not exists week_of date;
