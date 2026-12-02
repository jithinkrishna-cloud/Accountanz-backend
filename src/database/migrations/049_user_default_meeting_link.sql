-- Each user's default meeting link (Google Meet, Zoom, Teams), pre-filled when they request or schedule a meeting.
-- NULL = Accountanz's built-in video room.
ALTER TABLE users
  ADD COLUMN default_meeting_link VARCHAR(500) NULL;
