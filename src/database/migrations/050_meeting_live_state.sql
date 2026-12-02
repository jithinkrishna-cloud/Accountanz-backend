-- Live state of a meeting's Accountanz video call, from Stream webhooks (call.session_started / ended,
-- call.session_participant_joined). Drives the web "meeting is live now" alert for people not yet in the call.
ALTER TABLE meetings
  ADD COLUMN live_session_id VARCHAR(100) NULL,
  ADD COLUMN live_started_at DATETIME NULL,
  ADD COLUMN live_started_by BIGINT UNSIGNED NULL,
  ADD COLUMN live_ended_at DATETIME NULL;
