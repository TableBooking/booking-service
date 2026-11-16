import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { Database } from './database/database.service';
import { RabbitService } from './messaging/rabbit.service';

@Controller('health')
export class HealthController {
  constructor(private readonly db: Database, private readonly rabbit: RabbitService) {}

  @Get()
  live() { return { status: 'ok', service: 'booking-service' }; }

  @Get('ready')
  async ready() {
    try {
      await this.db.query('SELECT 1 FROM booking_requests LIMIT 1');
    } catch {
      throw new ServiceUnavailableException({ code: 'DATABASE_UNAVAILABLE', message: 'Booking database is not ready' });
    }
    // The HTTP service can accept durable requests while RabbitMQ is down.
    return { status: 'ok', database: 'up', messaging: this.rabbit.connected ? 'up' : 'recovering' };
  }
}
