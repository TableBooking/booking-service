import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { CONFIG, Settings } from '../config';
import { Database } from '../database/database.service';
import { DomainEvent } from './events';
import { EXCHANGE, RabbitService } from './rabbit.service';

interface OutboxRow { event_id: string; routing_key: string; payload: DomainEvent }

@Injectable()
export class OutboxRelay implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelay.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;

  constructor(private readonly db: Database, private readonly rabbit: RabbitService,
    @Inject(CONFIG) private readonly config: Settings) {}

  onModuleInit(): void {
    this.timer = setInterval(() => { void this.flushOnce(); }, this.config.outboxIntervalMs);
    this.timer.unref();
  }

  flushOnce(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.flush().catch(() => {
      this.logger.warn('Outbox database access failed; retrying on the next interval');
    }).finally(() => { this.running = undefined; });
    return this.running;
  }

  private async flush(): Promise<void> {
    if (!this.rabbit.connected) return;
    for (let i = 0; i < this.config.outboxBatchSize; i++) {
      const proceed = await this.db.transaction(async tx => {
        const result = await tx.query<OutboxRow>(`SELECT event_id,routing_key,payload FROM outbox_events
          WHERE published_at IS NULL ORDER BY attempts,created_at,event_id
          LIMIT 1 FOR UPDATE SKIP LOCKED`);
        const row = result.rows[0];
        if (!row) return false;
        try {
          await this.rabbit.publish(EXCHANGE, row.routing_key, Buffer.from(JSON.stringify(row.payload)), {
            type: row.routing_key, correlationId: row.payload.correlationId,
          });
        } catch {
          await tx.query('UPDATE outbox_events SET attempts=attempts+1 WHERE event_id=$1', [row.event_id]);
          this.logger.warn({ action: 'outbox-publish-retry', eventId: row.event_id, correlationId: row.payload.correlationId });
          return false;
        }
        await tx.query('UPDATE outbox_events SET published_at=now(),attempts=attempts+1 WHERE event_id=$1', [row.event_id]);
        return true;
      });
      if (!proceed) break;
    }
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
  }
}
