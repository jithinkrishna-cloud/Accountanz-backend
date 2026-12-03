-- Client request conversations: an assignee per document request, and one message thread per request.
-- CR numbers (CR-10001 …) are derived from the request id and are not stored.

ALTER TABLE document_requests
  ADD COLUMN assignee_id BIGINT UNSIGNED NULL AFTER requested_by,
  ADD KEY ix_docreq_assignee (assignee_id, status),
  ADD CONSTRAINT fk_docreq_assignee FOREIGN KEY (assignee_id) REFERENCES users(id) ON DELETE SET NULL;

-- Existing requests: the person who asked, while they are still active (otherwise unassigned until someone assigns it).
UPDATE document_requests r
  JOIN users u ON u.id = r.requested_by AND u.status = 'active'
   SET r.assignee_id = r.requested_by
 WHERE r.assignee_id IS NULL;

-- A request's conversation is an ordinary client-visible thread tied to it. NULL = a general Messages thread.
ALTER TABLE message_threads
  ADD COLUMN request_id BIGINT UNSIGNED NULL AFTER client_id,
  ADD UNIQUE KEY uq_thread_request (request_id),
  ADD CONSTRAINT fk_thread_request FOREIGN KEY (request_id) REFERENCES document_requests(id) ON DELETE CASCADE;
