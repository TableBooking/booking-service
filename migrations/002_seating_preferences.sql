ALTER TABLE booking_requests ADD COLUMN requested_table_ids TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE booking_projection ADD COLUMN table_ids TEXT[] NOT NULL DEFAULT '{}';
UPDATE booking_projection SET table_ids=ARRAY[table_id] WHERE table_id IS NOT NULL;
