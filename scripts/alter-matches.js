import 'dotenv/config';
import pg from 'pg';

const client = new pg.Client({
  host: process.env.PGHOST || 'db.bllktluachwroojlruxt.supabase.co',
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER || 'postgres',
  password: process.env.PGPASSWORD || '2dV%nNy8+&4peLU',
  database: process.env.PGDATABASE || 'postgres',
  ssl: { rejectUnauthorized: false },
});
await client.connect();
await client.query(`
  alter table public.matches
    add column if not exists completed_by_requester boolean not null default false,
    add column if not exists completed_by_seller boolean not null default false,
    add column if not exists payout_transfer_id text
`);
console.log('alter ok');
await client.end();
