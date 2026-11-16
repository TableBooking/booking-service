import { Module } from '@nestjs/common';
import { BookingController } from './booking/booking.controller';
import { BookingRepository } from './booking/booking.repository';
import { BookingService } from './booking/booking.service';
import { ProjectionService } from './booking/projection.service';
import { JwtGuard } from './common/auth';
import { CONFIG, loadSettings } from './config';
import { Database } from './database/database.service';
import { HealthController } from './health.controller';
import { RabbitService } from './messaging/rabbit.service';
import { OutboxRelay } from './messaging/outbox-relay';

@Module({
  controllers: [BookingController, HealthController],
  providers: [
    { provide: CONFIG, useFactory: loadSettings },
    Database, JwtGuard, BookingRepository, BookingService, ProjectionService, RabbitService, OutboxRelay,
  ],
})
export class AppModule {}
