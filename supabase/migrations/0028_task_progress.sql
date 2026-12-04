-- Tasks: optional progress slider. NULL = the task uses the plain status button; 0-100 = tracked with a slider.
alter table tasks add column if not exists progress smallint check (progress between 0 and 100);
