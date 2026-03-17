import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@hiveclip/db";

let sql: ReturnType<typeof postgres> | null = null;

export async function startDb() {
  const connectionString = process.env.DATABASE_URL
    || `postgresql://postgres.whufzsdchvoteocbggdu:MmuvpWCofeutrcOM@aws-0-us-east-1.pooler.supabase.com:6543/postgres`;
  sql = postgres(connectionString, { ssl: 'require' });
  const db = drizzle(sql, { schema });

  await sql`CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    display_name TEXT,
    role TEXT DEFAULT 'user',
    created_at TIMESTAMP DEFAULT now(),
    updated_at TIMESTAMP DEFAULT now()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS boards (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id UUID NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    description TEXT,
    status TEXT DEFAULT 'provisioning',
    brand_color TEXT,
    issue_prefix TEXT,
    created_at TIMESTAMP DEFAULT now(),
    updated_at TIMESTAMP DEFAULT now()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS vms (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    board_id UUID UNIQUE NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    provider TEXT DEFAULT 'vultr',
    vultr_instance_id TEXT UNIQUE,
    serverspace_server_id TEXT,
    region TEXT NOT NULL,
    plan TEXT NOT NULL,
    os TEXT NOT NULL,
    ip_address TEXT,
    internal_ip TEXT,
    hostname TEXT,
    admin_password TEXT,
    vnc_port INTEGER DEFAULT 5900,
    paperclip_port INTEGER DEFAULT 3100,
    vultr_status TEXT,
    power_status TEXT,
    server_status TEXT,
    paperclip_healthy BOOLEAN DEFAULT false,
    vnc_healthy BOOLEAN DEFAULT false,
    last_health_check TIMESTAMP,
    provisioning_step TEXT,
    provisioning_progress INTEGER DEFAULT 0,
    provisioning_total INTEGER DEFAULT 12,
    created_at TIMESTAMP DEFAULT now(),
    updated_at TIMESTAMP DEFAULT now()
  )`;

  return { db, sql };
}

export async function stopDb() {
  if (sql) await sql.end();
}

export { schema };
