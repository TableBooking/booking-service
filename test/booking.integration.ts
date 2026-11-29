import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { sign } from 'jsonwebtoken';
import { Pool } from 'pg';
import { Channel, ChannelModel, connect } from 'amqplib';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { BookingRepository } from '../src/booking/booking.repository';
import { ProjectionService } from '../src/booking/projection.service';
import { payloadHash } from '../src/booking/policy';
import { configureHttp } from '../src/common/http';
import { CONFIG } from '../src/config';
import { Database } from '../src/database/database.service';
import { migrate } from '../src/database/migrate';
import { CANCELLATION_REJECTED, CANCEL_REQUESTED, DomainEvent, REQUESTED } from '../src/messaging/events';
import { OutboxRelay } from '../src/messaging/outbox-relay';
import { DLQ, EXCHANGE, QUEUE, RabbitService } from '../src/messaging/rabbit.service';
import { BrokerProxy, correlationId, customerId, eventually, futureSlot, keys, otherId, staffId, stateEvent, testSettings, token } from './helpers';
import { expectHttpContract } from './http-contract';

describe('Booking service — PostgreSQL + RabbitMQ', () => {
  let app: INestApplication;
  let db: Database;
  let projections: ProjectionService;
  let rabbit: RabbitService;
  let relay: OutboxRelay;
  let broker: ChannelModel;
  let channel: Channel;
  let admin: Pool;
  let proxy: BrokerProxy;
  let vhost: string;
  const schema = `booking_test_${randomUUID().replaceAll('-', '')}`;
  const management = process.env.TEST_RABBITMQ_MANAGEMENT_URL ?? 'http://127.0.0.1:15684';
  const brokerUrl = new URL(process.env.TEST_RABBITMQ_URL ?? 'amqp://restaurant:restaurant_dev@127.0.0.1:5684');
  const managementAuth = `Basic ${Buffer.from(`${decodeURIComponent(brokerUrl.username)}:${decodeURIComponent(brokerUrl.password)}`).toString('base64')}`;

  async function manage(path: string, method: string, body?: object) {
    const response = await fetch(`${management}/api/${path}`, { method,
      headers: { Authorization: managementAuth, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok && response.status !== 404) throw new Error(`RabbitMQ test management request failed: ${response.status}`);
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL ?? 'postgresql://booking:booking_dev@127.0.0.1:5544/booking_db' });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const databaseUrl = new URL(process.env.TEST_DATABASE_URL ?? 'postgresql://booking:booking_dev@127.0.0.1:5544/booking_db');
    databaseUrl.searchParams.set('options', `-c search_path=${schema}`);
    const migrationPool = new Pool({ connectionString: databaseUrl.toString() });
    try { await migrate(migrationPool); await migrate(migrationPool); } finally { await migrationPool.end(); }

    vhost = `booking-test-${randomUUID()}`;
    await manage(`vhosts/${vhost}`, 'PUT');
    await manage(`permissions/${vhost}/${encodeURIComponent(decodeURIComponent(brokerUrl.username))}`, 'PUT', { configure: '.*', write: '.*', read: '.*' });
    const directUrl = new URL(brokerUrl);
    directUrl.pathname = `/${vhost}`;
    proxy = new BrokerProxy(brokerUrl);
    await proxy.start();
    const proxyUrl = new URL(directUrl);
    proxyUrl.hostname = '127.0.0.1'; proxyUrl.port = String(proxy.port);
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CONFIG).useValue(testSettings(databaseUrl.toString(), proxyUrl.toString())).compile();
    app = module.createNestApplication({ logger: false });
    configureHttp(app);
    await app.init();
    db = app.get(Database); projections = app.get(ProjectionService);
    rabbit = app.get(RabbitService); relay = app.get(OutboxRelay);
    await eventually(async () => rabbit.connected);
    broker = await connect(directUrl.toString());
    channel = await broker.createChannel();
    await channel.assertQueue('operations.requests.q', { durable: true });
    await channel.bindQueue('operations.requests.q', EXCHANGE, REQUESTED);
    await channel.bindQueue('operations.requests.q', EXCHANGE, CANCEL_REQUESTED);
  });

  beforeEach(async () => {
    await db.query('TRUNCATE cancellation_commands,booking_projection,booking_requests,inbox_events,outbox_events CASCADE');
    await channel.purgeQueue('operations.requests.q');
    await channel.purgeQueue(DLQ);
  });

  afterAll(async () => {
    if (app) await app.close();
    if (broker) await broker.close();
    if (proxy) await proxy.stop();
    if (vhost) await manage(`vhosts/${vhost}`, 'DELETE');
    if (admin) { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end(); }
  });

  const create = (key: string = randomUUID(), body: object = { slotId: futureSlot(), partySize: 4 }, jwt = token()) =>
    request(app.getHttpServer()).post('/api/bookings').set('Authorization', `Bearer ${jwt}`)
      .set('Idempotency-Key', key).set('X-Correlation-Id', correlationId).send(body);

  const get = (path: string, jwt = token()) => request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${jwt}`);
  const cancel = (id: string, jwt = token(), reason = 'Changed plans') =>
    request(app.getHttpServer()).post(`/api/bookings/${id}/cancellation-requests`)
      .set('Authorization', `Bearer ${jwt}`).send({ reason });

  it('returns 202/QUEUED and keeps the read model pending before Operations responds', async () => {
    const response = await create();
    expect(response.status).toBe(202);
    expect(response.body).toEqual({ bookingId: expect.any(String), processingStatus: 'QUEUED', createdAt: expect.any(String) });
    expect(response.headers['x-correlation-id']).toBe(correlationId);
    const detail = await get(`/api/bookings/${response.body.bookingId}`).expect(200);
    expect(detail.body).toMatchObject({ state: null, version: 0, customerId, partySize: 4 });
    expect(detail.body).not.toHaveProperty('tableId');
    expect(detail.body).not.toHaveProperty('contactEmail');
    const outbox = await db.query('SELECT * FROM outbox_events');
    expect(outbox.rows).toHaveLength(1);
    expect(outbox.rows[0].payload.data.email).toBe('guest@example.test');
    expect(outbox.rows[0].payload.correlationId).toBe(correlationId);
    expect(outbox.rows[0].published_at).toBeNull();
  });

  it('matches the V2 OpenAPI response schemas for all five endpoints and errors', async () => {
    const created = await create().expect(202);
    expectHttpContract('BookingReceipt', created.body);
    const id = created.body.bookingId;
    expectHttpContract('Booking', (await get(`/api/bookings/${id}`).expect(200)).body);
    expectHttpContract('BookingList', (await get('/api/bookings/mine').expect(200)).body);
    const command = await cancel(id).expect(202);
    expectHttpContract('CancellationReceipt', command.body);
    expectHttpContract('CancellationCommand', (await get(`/api/bookings/commands/${command.body.commandId}`).expect(200)).body);
    await projections.apply(stateEvent(id, 3, { state: 'CANCELLED', commandId: command.body.commandId }));
    expectHttpContract('Booking', (await get(`/api/bookings/${id}`).expect(200)).body);
    expectHttpContract('CancellationCommand', (await get(`/api/bookings/commands/${command.body.commandId}`).expect(200)).body);
    expectHttpContract('Error', (await get(`/api/bookings/${id}`, token(otherId)).expect(404)).body);
  });

  it('propagates the Gateway request ID through the response and durable outbox event', async () => {
    const gatewayId = randomUUID();
    const response = await create().set('X-Request-Id', gatewayId).expect(202);
    expect(response.headers['x-correlation-id']).toBe(gatewayId);
    const event = await db.query('SELECT payload FROM outbox_events WHERE aggregate_id=$1', [response.body.bookingId]);
    expect(event.rows[0].payload.correlationId).toBe(gatewayId);
  });

  it('accepts party size 12 and rejects missing keys, invalid DTOs, unknown ownership fields and dates', async () => {
    await create(randomUUID(), { slotId: futureSlot(), partySize: 12 }).expect(202);
    await request(app.getHttpServer()).post('/api/bookings').set('Authorization', `Bearer ${token()}`)
      .send({ slotId: futureSlot(), partySize: 4 }).expect(400);
    for (const body of [
      { slotId: futureSlot(), partySize: 0 }, { slotId: futureSlot(), partySize: 13 },
      { slotId: futureSlot(), partySize: '4' }, { slotId: '2099-02-30-lunch', partySize: 4 },
      { slotId: '2000-01-01-dinner', partySize: 4 }, { slotId: futureSlot(), partySize: 4, customerId: otherId },
      { slotId: futureSlot(), partySize: 4, tableId: 'T01' }, { slotId: futureSlot(), partySize: 4, note: null },
      { slotId: futureSlot(), partySize: 4, contactPhone: '1'.repeat(31) },
    ]) await create(randomUUID(), body).expect(400);
    await create('short').expect(400);
    await create('x'.repeat(129)).expect(400);
  });

  it('deduplicates three retries and ten concurrent requests atomically', async () => {
    const key = randomUUID();
    const first = await create(key).expect(202);
    for (let i = 0; i < 3; i++) expect((await create(key).expect(202)).body).toEqual(first.body);
    const results = await Promise.all(Array.from({ length: 10 }, () => create(key)));
    expect(results.every(result => result.status === 202 && result.body.bookingId === first.body.bookingId)).toBe(true);
    expect((await db.query('SELECT * FROM booking_requests')).rowCount).toBe(1);
    expect((await db.query('SELECT * FROM outbox_events')).rowCount).toBe(1);
    const fresh = await Promise.all(Array.from({ length: 10 }, () => create('concurrent-fresh-key')));
    expect(new Set(fresh.map(result => result.body.bookingId)).size).toBe(1);
    expect(fresh.every(result => result.status === 202)).toBe(true);
    expect((await db.query('SELECT * FROM booking_requests')).rowCount).toBe(2);
    expect((await db.query('SELECT * FROM outbox_events')).rowCount).toBe(2);
  });

  it('returns 409 for reused keys with different payloads, including concurrent races', async () => {
    const key = randomUUID();
    await create(key).expect(202);
    const conflict = await create(key, { slotId: futureSlot(), partySize: 5 }).expect(409);
    expect(conflict.body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', correlationId });
    const race = await Promise.all([create('different-payload-race'), create('different-payload-race', { slotId: futureSlot(), partySize: 6 })]);
    expect(race.map(result => result.status).sort()).toEqual([202, 409]);
    expect((await db.query('SELECT * FROM booking_requests')).rowCount).toBe(2);
    await create(key, { slotId: futureSlot(), partySize: 4 }, token(otherId)).expect(202);
  });

  it('keeps the original receipt after processing and replays a request after its date has passed', async () => {
    const key = randomUUID();
    const response = await create(key).expect(202);
    await projections.apply(stateEvent(response.body.bookingId));
    expect((await create(key).expect(202)).body).toEqual(response.body);
    const pastPayload = { slotId: '2000-01-01-dinner', partySize: 4 };
    await db.query('UPDATE booking_requests SET slot_id=$1,payload_hash=$2 WHERE id=$3',
      [pastPayload.slotId, payloadHash(pastPayload), response.body.bookingId]);
    expect((await create(key, pastPayload).expect(202)).body).toEqual(response.body);
  });

  it('rolls back both booking and cancellation when the outbox insert fails', async () => {
    const repository = app.get(BookingRepository);
    const fault = jest.spyOn(repository, 'enqueue').mockRejectedValueOnce(new Error('Injected outbox fault'));
    await create().expect(500);
    expect((await db.query('SELECT * FROM booking_requests')).rowCount).toBe(0);
    const booking = await create().expect(202);
    fault.mockRejectedValueOnce(new Error('Injected outbox fault'));
    await cancel(booking.body.bookingId).expect(500);
    fault.mockRestore();
    expect((await db.query('SELECT * FROM cancellation_commands')).rowCount).toBe(0);
    expect((await db.query('SELECT * FROM outbox_events')).rowCount).toBe(1);
  });

  it('verifies RS256, expiry, issuer, audience, subject and role locally', async () => {
    await request(app.getHttpServer()).get('/api/bookings/mine').expect(401);
    for (const jwt of [token(customerId, 'CUSTOMER', { expiresIn: -1 }), token(customerId, 'CUSTOMER', { audience: 'wrong' }),
      token(customerId, 'CUSTOMER', { issuer: 'wrong' }), token('not-a-uuid'), `${token()}corrupted`]) {
      await get('/api/bookings/mine', jwt).expect(401);
    }
    await get('/api/bookings/mine', token(customerId, 'ADMIN')).expect(403);
    for (const role of ['CUSTOMER', 'STAFF', 'MANAGER']) await get('/api/bookings/mine', token(randomUUID(), role)).expect(200);
    await create(randomUUID(), { slotId: futureSlot(), partySize: 4 }, token(customerId, 'CUSTOMER', {}, { email: undefined })).expect(401);
    const missingExpiry = sign({ sub: customerId, role: 'CUSTOMER' }, keys.privateKey, {
      algorithm: 'RS256', issuer: 'restaurant-auth', audience: 'restaurant-api',
    });
    const wrongAlgorithm = sign({ sub: customerId, role: 'CUSTOMER' }, 'wrong-secret', { algorithm: 'HS256', expiresIn: '5m' });
    await get('/api/bookings/mine', missingExpiry).expect(401);
    await get('/api/bookings/mine', wrongAlgorithm).expect(401);
  });

  it('rejects malformed JSON with a correlated 400 and protects every booking endpoint', async () => {
    const malformed = await request(app.getHttpServer()).post('/api/bookings')
      .set('Authorization', `Bearer ${token()}`).set('Content-Type', 'application/json').send('{bad-json').expect(400);
    expectHttpContract('Error', malformed.body);
    const id = randomUUID();
    for (const path of ['/api/bookings/mine', `/api/bookings/${id}`, `/api/bookings/commands/${id}`]) {
      await request(app.getHttpServer()).get(path).expect(401);
    }
    await request(app.getHttpServer()).post('/api/bookings').send({}).expect(401);
    await request(app.getHttpServer()).post(`/api/bookings/${id}/cancellation-requests`).send({}).expect(401);
  });

  it('hides other customers bookings and commands while allowing staff/manager detail reads', async () => {
    const booking = await create().expect(202);
    const id = booking.body.bookingId;
    await get(`/api/bookings/${id}`, token(otherId)).expect(404);
    await cancel(id, token(otherId)).expect(404);
    await get(`/api/bookings/${id}`, token(staffId, 'STAFF')).expect(200);
    await get(`/api/bookings/${id}`, token(staffId, 'MANAGER')).expect(200);
    await cancel(id, token(staffId, 'STAFF')).expect(404);
    const command = await cancel(id).expect(202);
    await get(`/api/bookings/commands/${command.body.commandId}`, token(otherId)).expect(404);
    await get(`/api/bookings/commands/${command.body.commandId}`, token(staffId, 'STAFF')).expect(404);
    await get('/api/bookings/not-a-uuid').expect(400);
    await get('/api/bookings/commands/not-a-uuid').expect(400);
  });

  it('lists only the owner with consistent pagination, filtering and empty pages', async () => {
    const first = await create().expect(202);
    await create().expect(202);
    await create(randomUUID(), { slotId: futureSlot(), partySize: 4 }, token(otherId)).expect(202);
    await projections.apply(stateEvent(first.body.bookingId, 2, { state: 'CONFIRMED' }));
    const page = await get('/api/bookings/mine?page=1&limit=1').expect(200);
    expect(page.body.meta).toEqual({ page: 1, limit: 1, total: 2, totalPages: 2 });
    expect(page.body.data).toHaveLength(1);
    const confirmed = await get('/api/bookings/mine?state=CONFIRMED').expect(200);
    expect(confirmed.body.data).toHaveLength(1);
    expect(confirmed.body.data[0].bookingId).toBe(first.body.bookingId);
    expect((await get('/api/bookings/mine?page=100').expect(200)).body.data).toEqual([]);
    for (const query of ['page=0', 'page=bad', 'page=1&page=2', 'limit=101', 'limit=-1', 'state=FAKE', 'customerId=fake']) {
      await get(`/api/bookings/mine?${query}`).expect(400);
    }
  });

  it('creates one PENDING cancellation for concurrent repeats and resolves it from an older event', async () => {
    const booking = await create().expect(202);
    const id = booking.body.bookingId;
    const responses = await Promise.all(Array.from({ length: 8 }, () => cancel(id)));
    expect(responses.every(response => response.status === 202)).toBe(true);
    expect(new Set(responses.map(response => response.body.commandId)).size).toBe(1);
    const commandId = responses[0].body.commandId;
    expect((await db.query('SELECT * FROM cancellation_commands')).rowCount).toBe(1);
    expect((await db.query('SELECT * FROM outbox_events')).rowCount).toBe(2);
    expect((await get(`/api/bookings/commands/${commandId}`).expect(200)).body.status).toBe('PENDING');
    await projections.apply(stateEvent(id, 4, { state: 'COMPLETED' }));
    await projections.apply(stateEvent(id, 3, { state: 'CANCELLED', commandId }));
    expect((await get(`/api/bookings/commands/${commandId}`).expect(200)).body.status).toBe('ACCEPTED');
    expect((await get(`/api/bookings/${id}`).expect(200)).body).toMatchObject({ state: 'COMPLETED', version: 4 });
    await rabbit.publish(EXCHANGE, CANCELLATION_REJECTED, Buffer.from(JSON.stringify({
      eventId: randomUUID(), eventType: CANCELLATION_REJECTED, schemaVersion: 1, aggregateId: id,
      occurredAt: new Date().toISOString(), producer: 'operations-service', correlationId,
      data: { commandId, customerId, reason: 'LATE_RESULT' },
    })));
    await eventually(async () => (await db.query('SELECT * FROM inbox_events')).rowCount === 3);
    expect((await get(`/api/bookings/commands/${commandId}`).expect(200)).body.status).toBe('ACCEPTED');
  });

  it('consumes accepted cancellation results over RabbitMQ and deduplicates eventId', async () => {
    const booking = await create().expect(202);
    const id = booking.body.bookingId;
    const command = await cancel(id).expect(202);
    const event = stateEvent(id, 2, { state: 'CANCELLED', commandId: command.body.commandId });
    for (let i = 0; i < 2; i++) await rabbit.publish(EXCHANGE, event.eventType, Buffer.from(JSON.stringify(event)));
    await eventually(async () => (await db.query('SELECT * FROM cancellation_commands WHERE status=$1', ['ACCEPTED'])).rowCount === 1);
    await eventually(async () => (await channel.checkQueue(QUEUE)).messageCount === 0);
    expect((await db.query('SELECT * FROM inbox_events')).rowCount).toBe(1);
    expect((await get(`/api/bookings/${id}`).expect(200)).body.state).toBe('CANCELLED');
  });

  it('handles cancellation rejection without changing SEATED and keeps the first terminal outcome', async () => {
    const booking = await create().expect(202);
    const id = booking.body.bookingId;
    await projections.apply(stateEvent(id, 3, { state: 'SEATED', tableId: 'T02' }));
    const command = await cancel(id).expect(202);
    const event: DomainEvent = {
      eventId: randomUUID(), eventType: CANCELLATION_REJECTED, schemaVersion: 1, aggregateId: id,
      occurredAt: new Date().toISOString(), producer: 'operations-service', correlationId,
      data: { commandId: command.body.commandId, customerId, reason: 'ALREADY_SEATED' },
    };
    await rabbit.publish(EXCHANGE, event.eventType, Buffer.from(JSON.stringify(event)));
    await eventually(async () => (await db.query("SELECT * FROM cancellation_commands WHERE status='REJECTED'")).rowCount === 1);
    const result = await get(`/api/bookings/commands/${command.body.commandId}`).expect(200);
    expect(result.body).toMatchObject({ status: 'REJECTED', reason: 'ALREADY_SEATED', resolvedAt: expect.any(String) });
    expect((await get(`/api/bookings/${id}`).expect(200)).body).toMatchObject({ state: 'SEATED', version: 3, tableId: 'T02' });
  });

  it('never regresses version 3 to version 2 and rolls inbox back on mismatched ownership', async () => {
    const booking = await create().expect(202);
    const id = booking.body.bookingId;
    const latest = stateEvent(id, 3, { state: 'CONFIRMED', tableId: 'T02' });
    await projections.apply(latest); await projections.apply(stateEvent(id, 2)); await projections.apply(latest);
    expect((await get(`/api/bookings/${id}`).expect(200)).body).toMatchObject({ state: 'CONFIRMED', version: 3, tableId: 'T02' });
    expect((await db.query('SELECT * FROM inbox_events')).rowCount).toBe(2);
    await expect(projections.apply(stateEvent(id, 4, { customerId: otherId }))).rejects.toThrow();
    expect((await db.query('SELECT * FROM inbox_events')).rowCount).toBe(2);
    expect((await get(`/api/bookings/${id}`).expect(200)).body.version).toBe(3);
  });

  it('publishes durable outbox messages with confirms, including create/cancel back to back', async () => {
    const booking = await create().expect(202);
    await cancel(booking.body.bookingId).expect(202);
    await relay.flushOnce();
    expect((await db.query('SELECT * FROM outbox_events WHERE published_at IS NOT NULL')).rowCount).toBe(2);
    const types: string[] = [];
    for (let i = 0; i < 2; i++) {
      const message = await channel.get('operations.requests.q');
      expect(message).toBeTruthy();
      if (!message) throw new Error('Expected Operations event');
      types.push(JSON.parse(message.content.toString()).eventType);
      expect(message.properties.deliveryMode).toBe(2);
      channel.ack(message);
    }
    expect(types.sort()).toEqual([CANCEL_REQUESTED, REQUESTED].sort());
  });

  it('does not mark mandatory unroutable messages published', async () => {
    await channel.unbindQueue('operations.requests.q', EXCHANGE, REQUESTED);
    try {
      await create().expect(202);
      await relay.flushOnce();
      const pending = await db.query('SELECT * FROM outbox_events');
      expect(pending.rows[0]).toMatchObject({ published_at: null, attempts: 1 });
    } finally { await channel.bindQueue('operations.requests.q', EXCHANGE, REQUESTED); }
    await relay.flushOnce();
    expect((await db.query('SELECT * FROM outbox_events WHERE published_at IS NOT NULL')).rowCount).toBe(1);
  });

  it('accepts requests through a real AMQP network outage and publishes after reconnection', async () => {
    await proxy.stop();
    try {
      await eventually(async () => !rabbit.connected);
      const result = await create().expect(202);
      await relay.flushOnce();
      expect((await db.query('SELECT * FROM outbox_events WHERE published_at IS NULL')).rowCount).toBe(1);
      expect((await get(`/api/bookings/${result.body.bookingId}`).expect(200)).body.state).toBeNull();
      expect((await request(app.getHttpServer()).get('/health/ready').expect(200)).body.messaging).toBe('recovering');
    } finally { await proxy.start(); }
    await eventually(async () => rabbit.connected);
    await relay.flushOnce();
    expect((await channel.checkQueue('operations.requests.q')).messageCount).toBe(1);
    expect((await db.query('SELECT * FROM outbox_events WHERE published_at IS NOT NULL')).rowCount).toBe(1);
  });

  it('retries a failed DB transaction before committing/ACK and routes poison messages to DLQ after bounded retries', async () => {
    const booking = await create().expect(202);
    const event = stateEvent(booking.body.bookingId);
    const fault = jest.spyOn(projections, 'apply').mockRejectedValueOnce(new Error('Transient database failure'));
    await rabbit.publish(EXCHANGE, event.eventType, Buffer.from(JSON.stringify(event)));
    await eventually(async () => (await db.query('SELECT * FROM inbox_events')).rowCount === 1);
    expect(fault).toHaveBeenCalledTimes(2);
    fault.mockRestore();
    await rabbit.publish(EXCHANGE, event.eventType, Buffer.from('{invalid-json'));
    await eventually(async () => (await channel.checkQueue(DLQ)).messageCount === 1);
    const dead = await channel.get(DLQ);
    if (!dead) throw new Error('Expected poison message in DLQ');
    expect(dead.properties.headers?.['x-booking-retry-count']).toBe(3);
    expect((await db.query('SELECT * FROM inbox_events')).rowCount).toBe(1);
    channel.ack(dead);
  });

  it('maps temporary database errors to the common 503 envelope', async () => {
    const failure = jest.spyOn(db, 'query').mockRejectedValueOnce(Object.assign(new Error('Database disconnected'), { code: 'ECONNRESET' }));
    const result = await get(`/api/bookings/${randomUUID()}`).expect(503);
    expect(result.body).toMatchObject({ code: 'SERVICE_UNAVAILABLE', correlationId: expect.any(String) });
    failure.mockRestore();
  });
});
