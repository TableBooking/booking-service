export function databaseConnection(env: NodeJS.ProcessEnv = process.env): { url: string; schema?: string } {
  let url: URL;
  try {
    url = new URL(env.DATABASE_URL ?? '');
  } catch {
    throw new Error('DATABASE_URL must be a PostgreSQL connection URI');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) {
    throw new Error('DATABASE_URL must be a PostgreSQL connection URI');
  }
  const supabase = /\.(supabase\.co|supabase\.com)$/.test(url.hostname);
  if (supabase && url.port === '6543') {
    throw new Error('Use a Supabase Direct or Session pooler connection on port 5432; migrations require session locks');
  }
  if (supabase) url.searchParams.set('sslmode', 'verify-full');
  if (env.DB_SSL_CA_PATH) url.searchParams.set('sslrootcert', env.DB_SSL_CA_PATH);
  const schema = env.DB_SCHEMA || (supabase ? 'booking' : undefined);
  if (schema) {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid DB_SCHEMA');
    const options = url.searchParams.get('options');
    url.searchParams.set('options', [options, `-c search_path=${schema}`].filter(Boolean).join(' '));
  }
  return { url: url.toString(), schema };
}
