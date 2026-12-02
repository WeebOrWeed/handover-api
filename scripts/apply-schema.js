// Applies supabase/schema.sql to the Handover Postgres database.
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import pg from 'pg';

const __dirname = dirname(fileURLToPath(import.meta.url));
const schemaPath = resolve(__dirname, '../../supabase/schema.sql');
const sql = readFileSync(schemaPath, 'utf8');

const hosts = [
  { host: process.env.PGHOST || 'db.bllktluachwroojlruxt.supabase.co', port: Number(process.env.PGPORT || 5432) },
  { host: 'aws-0-us-west-2.pooler.supabase.com', port: 6543 },
  { host: 'db.bllktluachwroojlruxt.supabase.co', port: 6543 },
];

const users = [process.env.PGUSER || 'postgres', 'postgres.bllktluachwroojlruxt'];

async function tryConnect() {
  const errors = [];
  for (const { host, port } of hosts) {
    for (const user of users) {
      const cfg = {
        host, port, user,
        password: process.env.PGPASSWORD || '2dV%nNy8+&4peLU',
        database: process.env.PGDATABASE || 'postgres',
        ssl: { rejectUnauthorized: false },
        connectionTimeoutMillis: 8000,
      };
      try {
        const client = new pg.Client(cfg);
        await client.connect();
        return client;
      } catch (e) {
        errors.push(`${user}@${host}:${port} -> ${e.message}`);
      }
    }
  }
  throw new Error('Could not connect to Supabase Postgres:\n' + errors.join('\n'));
}

const client = await tryConnect();
console.log('connected to', client.host, client.port, 'as', client.user);
try {
  await client.query(sql);
  console.log('schema applied OK');
  const tables = await client.query(
    `select tablename from pg_tables where schemaname='public' order by tablename`
  );
  console.log('tables:', tables.rows.map(r => r.tablename).join(', '));
} finally {
  await client.end();
}
