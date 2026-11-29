import { Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { Database } from '../database/database.service';
import { DomainEvent } from '../messaging/events';
import { BookingQueryDto, CreateBookingDto } from './dto';
import { BookingRow, CommandRow } from './types';

const BOOKING_SELECT = `SELECT r.*, p.state, p.aggregate_version, p.table_id, p.table_ids, p.updated_at
  FROM booking_requests r LEFT JOIN booking_projection p ON p.booking_id=r.id`;

@Injectable()
export class BookingRepository {
  constructor(private readonly db: Database) {}

  async findByKey(tx: PoolClient, customerId: string, key: string): Promise<BookingRow | undefined> {
    const result = await tx.query<BookingRow>('SELECT * FROM booking_requests WHERE customer_id=$1 AND idempotency_key=$2', [customerId, key]);
    return result.rows[0];
  }

  async insertRequest(tx: PoolClient, id: string, customerId: string, email: string, dto: CreateBookingDto, key: string, hash: string) {
    const result = await tx.query<BookingRow>(`INSERT INTO booking_requests
      (id,customer_id,contact_email,contact_phone,slot_id,party_size,note,idempotency_key,payload_hash,requested_table_ids,deposit_required)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,TRUE)
      ON CONFLICT(customer_id,idempotency_key) DO NOTHING RETURNING *`,
    [id, customerId, email, dto.contactPhone ?? null, dto.slotId, dto.partySize, dto.note ?? '', key, hash, dto.requestedTableIds ?? []]);
    return result.rows[0] as BookingRow | undefined;
  }

  async enqueue(tx: PoolClient, event: DomainEvent<unknown>): Promise<void> {
    await tx.query(`INSERT INTO outbox_events(event_id,aggregate_id,routing_key,payload)
      VALUES($1,$2,$3,$4::jsonb)`, [event.eventId, event.aggregateId, event.eventType, JSON.stringify(event)]);
  }

  async listOwned(customerId: string, query: BookingQueryDto) {
    // One repeatable-read snapshot keeps count and page consistent during concurrent updates.
    return this.db.transaction(async tx => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const args = [customerId, query.state ?? null];
      const where = 'WHERE r.customer_id=$1 AND ($2::text IS NULL OR p.state=$2)';
      const total = await tx.query<{ total: number }>(`SELECT count(*)::int AS total
        FROM booking_requests r LEFT JOIN booking_projection p ON p.booking_id=r.id ${where}`, args);
      const rows = await tx.query<BookingRow>(`${BOOKING_SELECT} ${where}
        ORDER BY r.created_at DESC,r.id DESC LIMIT $3 OFFSET $4`, [...args, query.limit, (query.page - 1) * query.limit]);
      return { rows: rows.rows, total: total.rows[0].total };
    });
  }

  async findVisible(id: string, customerId: string, privileged: boolean): Promise<BookingRow | undefined> {
    const result = await this.db.query<BookingRow>(`${BOOKING_SELECT}
      WHERE r.id=$1 AND (r.customer_id=$2 OR $3::boolean)`, [id, customerId, privileged]);
    return result.rows[0];
  }

  async lockOwned(tx: PoolClient, id: string, customerId: string): Promise<boolean> {
    const result = await tx.query('SELECT id FROM booking_requests WHERE id=$1 AND customer_id=$2 FOR UPDATE', [id, customerId]);
    return result.rows.length > 0;
  }

  async findPending(tx: PoolClient, bookingId: string): Promise<CommandRow | undefined> {
    const result = await tx.query<CommandRow>("SELECT * FROM cancellation_commands WHERE booking_id=$1 AND status='PENDING'", [bookingId]);
    return result.rows[0];
  }

  async insertCommand(tx: PoolClient, commandId: string, bookingId: string, customerId: string, reason?: string) {
    const result = await tx.query<CommandRow>(`INSERT INTO cancellation_commands(command_id,booking_id,customer_id,reason)
      VALUES($1,$2,$3,$4) RETURNING *`, [commandId, bookingId, customerId, reason ?? null]);
    return result.rows[0];
  }

  async findOwnedCommand(commandId: string, customerId: string): Promise<CommandRow | undefined> {
    const result = await this.db.query<CommandRow>('SELECT * FROM cancellation_commands WHERE command_id=$1 AND customer_id=$2', [commandId, customerId]);
    return result.rows[0];
  }
}
