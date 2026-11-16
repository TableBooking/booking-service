import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createServer, Server, Socket, connect as connectTcp } from 'node:net';
import { sign, SignOptions } from 'jsonwebtoken';
import { Settings } from '../src/config';
import { LifecycleEvent, STATE_CHANGED, StateData } from '../src/messaging/events';

export const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const customerId = randomUUID();
export const otherId = randomUUID();
export const staffId = randomUUID();
export const correlationId = randomUUID();

export function token(subject: string = customerId, role = 'CUSTOMER', options: SignOptions = {}, claims: Record<string, unknown> = {}) {
  return sign({ role, email: 'guest@example.test', ...claims }, keys.privateKey, {
    algorithm: 'RS256', subject, issuer: 'restaurant-auth', audience: 'restaurant-api', expiresIn: '5m', ...options,
  });
}

export function testSettings(databaseUrl: string, rabbitmqUrl: string): Settings {
  return {
    service: 'booking-service', port: 3004, databaseUrl, rabbitmqUrl,
    jwtPublicKey: keys.publicKey, jwtIssuer: 'restaurant-auth', jwtAudience: 'restaurant-api',
    timezone: 'Asia/Ho_Chi_Minh', outboxIntervalMs: 60000, outboxBatchSize: 10,
    rabbitReconnectMs: 100, retryDelayMs: 200, maxRetries: 2, publishTimeoutMs: 2000,
  };
}

export function futureSlot(): string {
  return `${new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10)}-dinner`;
}

export function stateEvent(bookingId: string, version = 1, data: Partial<StateData> = {}): LifecycleEvent & { eventType: typeof STATE_CHANGED } {
  return {
    eventId: randomUUID(), eventType: STATE_CHANGED, schemaVersion: 1,
    aggregateId: bookingId, aggregateVersion: version, producer: 'operations-service',
    correlationId, occurredAt: new Date().toISOString(),
    data: { previousState: null, state: 'REQUESTED', customerId,
      email: 'guest@example.test', slotId: futureSlot(), partySize: 4, actorId: 'operations', ...data },
  };
}

export async function eventually(check: () => Promise<boolean>, timeoutMs = 10000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for the expected condition');
}

// A real TCP outage isolates this service from the broker without stopping other projects.
export class BrokerProxy {
  private server?: Server;
  private readonly sockets = new Set<Socket>();
  port = 0;

  constructor(private readonly upstream: URL) {}

  async start(): Promise<void> {
    this.server = createServer(client => {
      const upstream = connectTcp(Number(this.upstream.port || 5672), this.upstream.hostname);
      this.sockets.add(client); this.sockets.add(upstream);
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
      client.on('close', () => { this.sockets.delete(client); upstream.destroy(); });
      upstream.on('close', () => { this.sockets.delete(upstream); client.destroy(); });
      client.pipe(upstream).pipe(client);
    });
    const server = this.server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', () => {
        server.off('error', reject);
        this.port = (server.address() as { port: number }).port;
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
