import { randomUUID } from 'node:crypto';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { BookingState } from '../booking/types';
import requestedSchema from './schemas/booking.requested.v1.schema.json';
import cancelSchema from './schemas/booking.cancel-requested.v1.schema.json';
import stateSchema from './schemas/booking.state-changed.v1.schema.json';
import rejectedSchema from './schemas/booking.cancellation-rejected.v1.schema.json';

export const REQUESTED = 'booking.requested.v1';
export const CANCEL_REQUESTED = 'booking.cancel-requested.v1';
export const STATE_CHANGED = 'booking.state-changed.v1';
export const CANCELLATION_REJECTED = 'booking.cancellation-rejected.v1';

export interface DomainEvent<T = unknown> {
  eventId: string; eventType: string; schemaVersion: 1; aggregateId: string;
  aggregateVersion?: number; occurredAt: string; producer: string; correlationId: string; data: T;
}
export interface StateData {
  previousState: BookingState | null; state: BookingState; customerId: string;
  email: string; slotId: string; partySize: number; actorId: string;
  tableId?: string | null; reason?: string | null; commandId?: string;
  tableIds?: string[];
  slotStartsAt?: string;
}
export interface RejectionData { commandId: string; customerId: string; reason: string }
export type LifecycleEvent =
  | (DomainEvent<StateData> & { eventType: typeof STATE_CHANGED; aggregateVersion: number })
  | (DomainEvent<RejectionData> & { eventType: typeof CANCELLATION_REJECTED });

const ajv = new Ajv2020({ allErrors: true });
addFormats(ajv);
const validators = new Map([
  [REQUESTED, ajv.compile(requestedSchema)], [CANCEL_REQUESTED, ajv.compile(cancelSchema)],
  [STATE_CHANGED, ajv.compile(stateSchema)], [CANCELLATION_REJECTED, ajv.compile(rejectedSchema)],
]);

export function validateEvent(value: unknown): asserts value is DomainEvent {
  const eventType = value && typeof value === 'object' && 'eventType' in value ? value.eventType : undefined;
  const validate = typeof eventType === 'string' ? validators.get(eventType) : undefined;
  if (!validate || !validate(value)) throw new Error('Invalid event contract');
}

export function parseLifecycleEvent(content: Buffer): LifecycleEvent {
  const value: unknown = JSON.parse(content.toString('utf8'));
  validateEvent(value);
  if ((value.eventType !== STATE_CHANGED && value.eventType !== CANCELLATION_REJECTED)
    || value.producer !== 'operations-service') throw new Error('Unexpected lifecycle event producer or type');
  return value as LifecycleEvent;
}

export function newEvent<T>(eventType: string, aggregateId: string, data: T, correlationId: string): DomainEvent<T> {
  const event: DomainEvent<T> = {
    eventId: randomUUID(), eventType, schemaVersion: 1, aggregateId,
    occurredAt: new Date().toISOString(), producer: 'booking-service', correlationId, data,
  };
  validateEvent(event);
  return event;
}
