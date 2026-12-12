import { Client } from 'pg';
import { databaseConnection } from '../src/database/connection';

const uri = 'postgresql://postgres.project:encoded%40password@aws-0-region.pooler.supabase.com:5432/postgres';

describe('Supabase database connection', () => {
  it('uses verified TLS and a private booking schema on the session pooler', () => {
    const connection = databaseConnection({ DATABASE_URL: `${uri}?sslmode=no-verify` });
    const client = new Client({ connectionString: connection.url });
    expect(connection.schema).toBe('booking');
    expect(client.ssl).toEqual({});
    expect(new URL(connection.url).searchParams.get('options')).toBe('-c search_path=booking');
    expect(client.password).toBe('encoded@password');
    expect(new URL(connection.url).searchParams.get('sslmode')).toBe('verify-full');
  });

  it('supports direct connections and explicit schema names without changing other PostgreSQL options', () => {
    const connection = databaseConnection({ DATABASE_URL: 'postgresql://postgres:secret@db.project.supabase.co:5432/postgres?options=-c%20statement_timeout%3D5000', DB_SCHEMA: 'booking_custom' });
    expect(new URL(connection.url).searchParams.get('options')).toBe('-c statement_timeout=5000 -c search_path=booking_custom');
    expect(connection.schema).toBe('booking_custom');
  });

  it('leaves local integration test search paths and TLS unchanged', () => {
    const connection = databaseConnection({ DATABASE_URL: 'postgresql://booking:secret@localhost/booking_test?options=-c%20search_path%3Dtest_schema' });
    const client = new Client({ connectionString: connection.url });
    expect(connection.schema).toBeUndefined();
    expect(new URL(connection.url).searchParams.get('options')).toBe('-c search_path=test_schema');
    expect(client.ssl).toBe(false);
  });

  it('passes an optional CA path to the PostgreSQL driver', () => {
    const connection = databaseConnection({ DATABASE_URL: uri, DB_SSL_CA_PATH: './certificates/supabase.crt' });
    expect(new URL(connection.url).searchParams.get('sslrootcert')).toBe('./certificates/supabase.crt');
  });

  it('rejects transaction pooling, unsafe schema names, missing and invalid URIs', () => {
    expect(() => databaseConnection({ DATABASE_URL: uri.replace(':5432', ':6543') })).toThrow('Session pooler');
    expect(() => databaseConnection({ DATABASE_URL: uri, DB_SCHEMA: 'booking; DROP SCHEMA public' })).toThrow('Invalid DB_SCHEMA');
    expect(() => databaseConnection({ DATABASE_URL: 'https://project.supabase.co' })).toThrow('PostgreSQL');
    expect(() => databaseConnection({})).toThrow('PostgreSQL');
  });
});
