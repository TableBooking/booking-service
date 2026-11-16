import { createPublicKey, KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const CONFIG = Symbol('BOOKING_CONFIG');

export interface Settings {
  service: string;
  port: number;
  databaseUrl: string;
  rabbitmqUrl: string;
  jwtPublicKey: KeyObject;
  jwtIssuer: string;
  jwtAudience: string;
  timezone: string;
  outboxIntervalMs: number;
  outboxBatchSize: number;
  rabbitReconnectMs: number;
  retryDelayMs: number;
  maxRetries: number;
  publishTimeoutMs: number;
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const required = (name: string): string => {
    const value = env[name];
    if (!value) throw new Error(`Missing environment variable: ${name}`);
    return value;
  };
  const integer = (name: string, fallback: number, min = 1, max = 2_147_483_647): number => {
    const value = env[name] === undefined ? fallback : Number(env[name]);
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`Invalid environment variable: ${name}`);
    }
    return value;
  };
  const databaseUrl = required('DATABASE_URL');
  const rabbitmqUrl = required('RABBITMQ_URL');
  if (!['postgres:', 'postgresql:'].includes(new URL(databaseUrl).protocol)) {
    throw new Error('DATABASE_URL must use PostgreSQL');
  }
  if (!['amqp:', 'amqps:'].includes(new URL(rabbitmqUrl).protocol)) {
    throw new Error('RABBITMQ_URL must use AMQP');
  }
  const jwtPublicKey = createPublicKey(readFileSync(required('JWT_PUBLIC_KEY_PATH')));
  if (jwtPublicKey.asymmetricKeyType !== 'rsa' || (jwtPublicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new Error('JWT public key must be an RSA key of at least 2048 bits');
  }
  const timezone = env.RESTAURANT_TIMEZONE ?? 'Asia/Ho_Chi_Minh';
  new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format();
  return {
    service: env.SERVICE ?? 'booking-service',
    port: integer('PORT', 3004, 1, 65535),
    databaseUrl, rabbitmqUrl, jwtPublicKey, timezone,
    jwtIssuer: env.JWT_ISSUER ?? 'restaurant-auth',
    jwtAudience: env.JWT_AUDIENCE ?? 'restaurant-api',
    outboxIntervalMs: integer('OUTBOX_INTERVAL_MS', 1000),
    outboxBatchSize: integer('OUTBOX_BATCH_SIZE', 10, 1, 100),
    rabbitReconnectMs: integer('RABBIT_RECONNECT_MS', 2000),
    retryDelayMs: integer('RABBIT_RETRY_DELAY_MS', 5000),
    maxRetries: integer('RABBIT_MAX_RETRIES', 3, 0, 100),
    publishTimeoutMs: integer('RABBIT_PUBLISH_TIMEOUT_MS', 5000),
  };
}
