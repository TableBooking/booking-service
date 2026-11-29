-- Historical requests retain their existing workflow; new inserts opt in explicitly.
ALTER TABLE booking_requests ADD COLUMN deposit_required BOOLEAN NOT NULL DEFAULT FALSE;
