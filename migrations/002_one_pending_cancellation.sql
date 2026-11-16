-- Policy: rapid repeated requests return the existing PENDING command.
-- Lock booking_requests before checking/inserting; this index is the final concurrency guard.
CREATE UNIQUE INDEX ux_one_pending_cancellation
  ON cancellation_commands(booking_id) WHERE status='PENDING';
