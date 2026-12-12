import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSettings } from '../src/config';
import { keys } from './helpers';

describe('Booking HTTP port', () => {
  const directory = mkdtempSync(join(tmpdir(), 'booking-config-'));
  const publicKeyPath = join(directory, 'auth-public.pem');
  const env = {
    DATABASE_URL: 'postgresql://booking:secret@localhost/booking_test',
    RABBITMQ_URL: 'amqp://localhost',
    JWT_PUBLIC_KEY_PATH: publicKeyPath,
  };

  beforeAll(() => writeFileSync(publicKeyPath, keys.publicKey.export({ type: 'spki', format: 'pem' })));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  it('uses the Gateway Booking port, separate from Tracking on 3004', () => {
    expect(loadSettings(env).port).toBe(3002);
  });

  it('honors an explicit port for independent deployments', () => {
    expect(loadSettings({ ...env, PORT: '13002' }).port).toBe(13002);
  });
});
