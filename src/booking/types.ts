export const STATES = ['REQUESTED', 'CONFIRMED', 'REJECTED', 'CANCELLED', 'CHECKED_IN', 'SEATED', 'COMPLETED', 'NO_SHOW'] as const;
export type BookingState = typeof STATES[number];
export type CommandStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED';

export interface BookingRow {
  id: string; customer_id: string; contact_email: string; contact_phone: string | null;
  slot_id: string; party_size: number; note: string; payload_hash: string;
  processing_status: 'QUEUED' | 'PROCESSED' | 'FAILED'; created_at: Date;
  state?: BookingState | null; aggregate_version?: number | null; table_id?: string | null; updated_at?: Date | null;
  requested_table_ids?: string[]; table_ids?: string[];
  deposit_required?: boolean;
}

export interface CommandRow {
  command_id: string; booking_id: string; customer_id: string; status: CommandStatus;
  reason: string | null; created_at: Date; resolved_at: Date | null;
}

export function bookingResponse(row: BookingRow) {
  return {
    bookingId: row.id, customerId: row.customer_id, slotId: row.slot_id,
    partySize: row.party_size, note: row.note, state: row.state ?? null,
    ...(row.deposit_required === undefined ? {} : { depositRequired: row.deposit_required }),
    ...(row.contact_phone == null ? {} : { contactPhone: row.contact_phone }),
    version: row.aggregate_version ?? 0,
    requestedTableIds: row.requested_table_ids ?? [], tableIds: row.table_ids ?? (row.table_id ? [row.table_id] : []),
    ...(row.table_id == null ? {} : { tableId: row.table_id }),
    createdAt: row.created_at.toISOString(),
    ...(row.updated_at == null ? {} : { updatedAt: row.updated_at.toISOString() }),
  };
}

export function commandResponse(row: CommandRow) {
  return {
    commandId: row.command_id, bookingId: row.booking_id, status: row.status,
    ...(row.reason === null ? {} : { reason: row.reason }),
    createdAt: row.created_at.toISOString(),
    ...(row.resolved_at === null ? {} : { resolvedAt: row.resolved_at.toISOString() }),
  };
}
