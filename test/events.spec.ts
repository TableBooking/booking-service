import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CANCEL_REQUESTED, newEvent, parseLifecycleEvent, REQUESTED, validateEvent } from '../src/messaging/events';
import { correlationId, customerId, futureSlot, stateEvent } from './helpers';

describe('V2 event contracts', () => {
  it.each(['booking.requested.v1', 'booking.cancel-requested.v1', 'booking.state-changed.v1', 'booking.cancellation-rejected.v1'])('validates handoff fixture %s', name => {
    const value: unknown = JSON.parse(readFileSync(join(__dirname, 'fixtures', `${name}.json`), 'utf8'));
    expect(() => validateEvent(value)).not.toThrow();
  });

  it('produces the requested envelope with email and accepts a party of 12', () => {
    const event = newEvent(REQUESTED, randomUUID(), { customerId, email: 'guest@example.test', slotId: futureSlot(), partySize: 12 }, correlationId);
    expect(event.producer).toBe('booking-service');
    expect(event.schemaVersion).toBe(1);
    expect(() => validateEvent(event)).not.toThrow();
  });

  it('produces a cancellation command with a stable commandId', () => {
    const commandId = randomUUID();
    const event = newEvent(CANCEL_REQUESTED, randomUUID(), { customerId, commandId, reason: 'Changed plans' }, correlationId);
    expect(event.data.commandId).toBe(commandId);
    expect(() => validateEvent(event)).not.toThrow();
  });

  it('validates seating preferences and multi-table lifecycle allocations', () => {
    const input = { customerId, email: 'guest@example.test', slotId: futureSlot(), partySize: 6 };
    expect(() => newEvent(REQUESTED, randomUUID(), {...input, requestedTableIds:['T01','T02']}, correlationId)).not.toThrow();
    for (const requestedTableIds of [[],['T01','T01'],[''],[1],null]) {
      expect(() => newEvent(REQUESTED, randomUUID(), {...input, requestedTableIds}, correlationId)).toThrow();
    }
    const event = stateEvent(randomUUID());
    expect(() => parseLifecycleEvent(Buffer.from(JSON.stringify({...event,data:{...event.data,tableIds:['T01','T02']}})))).not.toThrow();
  });

  it('rejects renamed data.email, unknown fields and party size 13', () => {
    const input = { customerId, email: 'guest@example.test', slotId: futureSlot(), partySize: 4 };
    for (const data of [{ ...input, email: undefined, contactEmail: input.email }, { ...input, partySize: 13 }, { ...input, tableId: 'T01' }]) {
      expect(() => newEvent(REQUESTED, randomUUID(), data, correlationId)).toThrow('Invalid event contract');
    }
  });

  it('requires aggregateVersion for lifecycle state changes', () => {
    const event = stateEvent(randomUUID());
    const missingVersion = { ...event, aggregateVersion: undefined };
    expect(() => parseLifecycleEvent(Buffer.from(JSON.stringify(missingVersion)))).toThrow();
    expect(() => parseLifecycleEvent(Buffer.from(JSON.stringify(event)))).not.toThrow();
  });

  it('rejects invalid JSON and lifecycle messages from another producer', () => {
    expect(() => parseLifecycleEvent(Buffer.from('{bad-json'))).toThrow();
    expect(() => parseLifecycleEvent(Buffer.from(JSON.stringify({ ...stateEvent(randomUUID()), producer: 'booking-service' })))).toThrow();
  });
});
