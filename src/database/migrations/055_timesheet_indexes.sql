-- Weekly timesheet and effort-by-client reports read time by date range and by person.
-- Indexes only: no data changes. work_logs already has (user_id, logged_on).

ALTER TABLE work_logs
  ADD KEY ix_worklog_date (logged_on);

ALTER TABLE project_item_worklogs
  ADD KEY ix_project_worklog_user_date (user_id, work_date),
  ADD KEY ix_project_worklog_date (work_date);
