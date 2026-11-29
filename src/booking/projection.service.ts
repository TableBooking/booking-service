import { Injectable, Logger } from '@nestjs/common';
import { Database } from '../database/database.service';
import { CANCELLATION_REJECTED, LifecycleEvent, STATE_CHANGED } from '../messaging/events';

@Injectable()
export class ProjectionService {
  private readonly logger = new Logger(ProjectionService.name);
  constructor(private readonly db: Database) {}

  async apply(event: LifecycleEvent): Promise<void> {
    await this.db.transaction(async tx => {
      const inbox = await tx.query(`INSERT INTO inbox_events(event_id,aggregate_id,aggregate_version)
        VALUES($1,$2,$3) ON CONFLICT(event_id) DO NOTHING RETURNING event_id`,
      [event.eventId, event.aggregateId, event.aggregateVersion ?? null]);
      if (!inbox.rows.length) return;
      const owner = await tx.query<{ customer_id: string }>('SELECT customer_id FROM booking_requests WHERE id=$1', [event.aggregateId]);
      if (!owner.rows.length || owner.rows[0].customer_id !== event.data.customerId.toLowerCase()) {
        throw new Error('Lifecycle event does not match a local booking owner');
      }
      if (event.eventType === STATE_CHANGED) {
        await tx.query(`INSERT INTO booking_projection(booking_id,customer_id,state,aggregate_version,table_id,updated_at,table_ids)
          VALUES($1,$2,$3,$4,$5,$6,$7)
          ON CONFLICT(booking_id) DO UPDATE SET state=EXCLUDED.state,
            aggregate_version=EXCLUDED.aggregate_version,table_id=EXCLUDED.table_id,updated_at=EXCLUDED.updated_at,table_ids=EXCLUDED.table_ids
          WHERE booking_projection.aggregate_version < EXCLUDED.aggregate_version`,
        [event.aggregateId, event.data.customerId, event.data.state, event.aggregateVersion, event.data.tableId ?? null, event.occurredAt,event.data.tableIds ?? (event.data.tableId ? [event.data.tableId] : [])]);
        await tx.query("UPDATE booking_requests SET processing_status='PROCESSED' WHERE id=$1", [event.aggregateId]);
      }
      const commandId = event.data.commandId;
      if (commandId && (event.eventType === CANCELLATION_REJECTED || event.data.state === 'CANCELLED')) {
        const command = await tx.query(`SELECT command_id FROM cancellation_commands
          WHERE command_id=$1 AND booking_id=$2 AND customer_id=$3`, [commandId, event.aggregateId, event.data.customerId]);
        if (!command.rows.length) throw new Error('Lifecycle event does not match a local cancellation command');
        // A late state event can resolve its command without rolling the projection back.
        await tx.query(`UPDATE cancellation_commands SET status=$1,reason=$2,resolved_at=$3
          WHERE command_id=$4 AND status='PENDING'`,
        [event.eventType === CANCELLATION_REJECTED ? 'REJECTED' : 'ACCEPTED', event.data.reason ?? null, event.occurredAt, commandId]);
      }
    });
    this.logger.log({ action: 'lifecycle-event-processed', eventId: event.eventId,
      bookingId: event.aggregateId, correlationId: event.correlationId });
  }
}
