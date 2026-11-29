import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { isEmail } from 'class-validator';
import { Principal } from '../common/auth';
import { CONFIG, Settings } from '../config';
import { Database } from '../database/database.service';
import { CANCEL_REQUESTED, newEvent, REQUESTED } from '../messaging/events';
import { BookingRepository } from './booking.repository';
import { BookingQueryDto, CancelDto, CreateBookingDto } from './dto';
import { payloadHash, validateSlot } from './policy';
import { bookingResponse, BookingRow, commandResponse } from './types';

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name);
  constructor(
    private readonly db: Database,
    private readonly repository: BookingRepository,
    @Inject(CONFIG) private readonly config: Settings,
  ) {}

  async create(user: Principal, dto: CreateBookingDto, key: unknown, correlationId: string) {
    if (typeof key !== 'string' || key.length < 8 || key.length > 128 || !key.trim()
      || [...key].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
      throw new BadRequestException({ code: 'INVALID_IDEMPOTENCY_KEY', message: 'Idempotency-Key must contain 8 to 128 characters' });
    }
    if (!user.email || !isEmail(user.email)) {
      throw new UnauthorizedException({ code: 'EMAIL_CLAIM_REQUIRED', message: 'A valid email claim is required to create a booking' });
    }
    const hash = payloadHash(dto);
    const receipt = (row: BookingRow) => {
      if (row.payload_hash !== hash) {
        throw new ConflictException({ code: 'IDEMPOTENCY_CONFLICT', message: 'This Idempotency-Key was used with a different payload' });
      }
      return { bookingId: row.id, processingStatus: 'QUEUED' as const, createdAt: row.created_at.toISOString() };
    };
    const result = await this.db.transaction(async tx => {
      const existing = await this.repository.findByKey(tx, user.id, key);
      if (existing) return receipt(existing);
      validateSlot(dto.slotId, this.config.timezone);
      const id = randomUUID();
      const inserted = await this.repository.insertRequest(tx, id, user.id, user.email!, dto, key, hash);
      if (!inserted) {
        // ON CONFLICT waits for the concurrent writer; the next statement sees its committed row.
        const winner = await this.repository.findByKey(tx, user.id, key);
        if (!winner) throw new Error('Idempotency row disappeared');
        return receipt(winner);
      }
      const event = newEvent(REQUESTED, id, {
        customerId: user.id, email: user.email!, slotId: dto.slotId,
        partySize: dto.partySize, note: dto.note ?? '', depositRequired: true,
        ...(dto.contactPhone === undefined ? {} : { contactPhone: dto.contactPhone }),
        ...(dto.requestedTableIds === undefined ? {} : { requestedTableIds: dto.requestedTableIds }),
      }, correlationId);
      await this.repository.enqueue(tx, event);
      return receipt(inserted);
    });
    this.logger.log({ action: 'booking-request-received', bookingId: result.bookingId, correlationId });
    return result;
  }

  async mine(user: Principal, query: BookingQueryDto) {
    const result = await this.repository.listOwned(user.id, query);
    return {
      data: result.rows.map(bookingResponse),
      meta: { page: query.page, limit: query.limit, total: result.total, totalPages: Math.ceil(result.total / query.limit) },
    };
  }

  async detail(user: Principal, id: string) {
    const row = await this.repository.findVisible(id, user.id, user.role === 'STAFF' || user.role === 'MANAGER');
    if (!row) throw new NotFoundException({ code: 'BOOKING_NOT_FOUND', message: 'Booking not found' });
    return bookingResponse(row);
  }

  async cancel(user: Principal, bookingId: string, dto: CancelDto, correlationId: string) {
    const result = await this.db.transaction(async tx => {
      if (!await this.repository.lockOwned(tx, bookingId, user.id)) {
        throw new NotFoundException({ code: 'BOOKING_NOT_FOUND', message: 'Booking not found' });
      }
      const pending = await this.repository.findPending(tx, bookingId);
      if (pending) return { commandId: pending.command_id, bookingId, status: 'PENDING' as const };
      const commandId = randomUUID();
      await this.repository.insertCommand(tx, commandId, bookingId, user.id, dto.reason);
      await this.repository.enqueue(tx, newEvent(CANCEL_REQUESTED, bookingId, {
        commandId, customerId: user.id, ...(dto.reason === undefined ? {} : { reason: dto.reason }),
      }, correlationId));
      return { commandId, bookingId, status: 'PENDING' as const };
    });
    this.logger.log({ action: 'cancellation-request-received', bookingId, commandId: result.commandId, correlationId });
    return result;
  }

  async command(user: Principal, commandId: string) {
    const row = await this.repository.findOwnedCommand(commandId, user.id);
    if (!row) throw new NotFoundException({ code: 'COMMAND_NOT_FOUND', message: 'Cancellation command not found' });
    return commandResponse(row);
  }
}
