import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { CreateBookingDto } from './dto';

export function payloadHash(dto: CreateBookingDto): string {
  return createHash('sha256').update(JSON.stringify({
    slotId: dto.slotId, partySize: dto.partySize,
    note: dto.note ?? '', contactPhone: dto.contactPhone ?? null,
    ...(dto.requestedTableIds?.length ? { requestedTableIds: [...dto.requestedTableIds].sort() } : {}),
  })).digest('hex');
}

export function validateSlot(slotId: string, timezone: string, now = new Date()): void {
  const date = slotId.slice(0, 10);
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}-(lunch|dinner)$/.test(slotId)
    || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new BadRequestException({ code: 'INVALID_SLOT', message: 'slotId must contain a valid calendar date and lunch or dinner' });
  }
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  if (date < today) {
    throw new BadRequestException({ code: 'SLOT_IN_PAST', message: 'The slot date must not be in the past' });
  }
}
