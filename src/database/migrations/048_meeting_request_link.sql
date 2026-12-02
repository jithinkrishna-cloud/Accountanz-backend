-- A client can give their own meeting link (Google Meet, Zoom, Teams) when asking for a meeting.
-- Empty means the meeting uses Accountanz's built-in video room (Stream).
ALTER TABLE meeting_requests
  ADD COLUMN meeting_link VARCHAR(500) NULL AFTER duration_minutes;
