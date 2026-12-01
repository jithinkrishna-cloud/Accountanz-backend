-- Stream video integration for meetings
ALTER TABLE meetings
  ADD COLUMN stream_call_id VARCHAR(128) NULL AFTER meeting_link,
  ADD COLUMN join_token CHAR(64) NULL AFTER stream_call_id,
  ADD COLUMN recording_status VARCHAR(32) NOT NULL DEFAULT 'not_started' AFTER join_token,
  ADD COLUMN recording_url VARCHAR(1000) NULL AFTER recording_status,
  ADD COLUMN recording_filename VARCHAR(255) NULL AFTER recording_url,
  ADD COLUMN recording_started_at DATETIME NULL AFTER recording_filename,
  ADD COLUMN recording_ended_at DATETIME NULL AFTER recording_started_at,
  ADD UNIQUE KEY uq_meetings_join_token (join_token),
  ADD KEY ix_meetings_stream_call_id (stream_call_id);
