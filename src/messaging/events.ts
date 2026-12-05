import { randomUUID } from 'node:crypto';
import { EVENT_TYPES, createEventValidator, type EventEnvelope, type BookingStateChangedEvent, type BookingCancellationRejectedEvent } from '@tablebooking/contracts';

export const { REQUESTED, CANCEL_REQUESTED, STATE_CHANGED, CANCELLATION_REJECTED } = EVENT_TYPES;
export type DomainEvent<T = unknown> = EventEnvelope<T>;
export type StateData = BookingStateChangedEvent['data'];
export type RejectionData = BookingCancellationRejectedEvent['data'];
export type LifecycleEvent = BookingStateChangedEvent | BookingCancellationRejectedEvent;
const validate = createEventValidator([REQUESTED, CANCEL_REQUESTED, STATE_CHANGED, CANCELLATION_REJECTED]);
export function validateEvent(value: unknown): asserts value is DomainEvent {
  if (!validate(value)) throw new Error('Invalid event contract');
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
