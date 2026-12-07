import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import logger from '../core/logger';
import { PrismaClient } from '../generated/prisma/client';

let pool: Pool | null = null;
let prismaInstance: PrismaClient | null = null;
let dbConnected = false;

export function isDatabaseConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

export function isDatabaseConnected(): boolean {
  return dbConnected;
}

function createPrismaClient(): PrismaClient {
  const connectionString = process.env.DATABASE_URL?.trim();
  pool = new Pool({
    connectionString: connectionString || 'postgresql://invalid:invalid@127.0.0.1:5432/invalid',
    connectionTimeoutMillis: 5000,
    max: 5,
  });
  pool.on('error', (err) => {
    logger.warn({ err: err.message }, 'PostgreSQL pool error');
  });

  const adapter = new PrismaPg(pool);
  return new PrismaClient({
    adapter,
    log: process.env.PRISMA_LOG_QUERIES === 'true' ? ['query', 'warn', 'error'] : ['warn', 'error'],
  });
}

export function getPrismaClient(): PrismaClient | null {
  if (!isDatabaseConfigured()) return null;
  if (!prismaInstance) {
    prismaInstance = createPrismaClient();
  }
  return prismaInstance;
}

const prisma = getPrismaClient();

export interface DatabaseHealth {
  configured: boolean;
  connected: boolean;
  latencyMs?: number;
  tableCount?: number;
  host?: string;
  error?: string;
}

function redactDbHost(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`;
  } catch {
    return 'unknown';
  }
}

export async function checkDatabaseHealth(): Promise<DatabaseHealth> {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    dbConnected = false;
    return { configured: false, connected: false };
  }

  const client = getPrismaClient();
  if (!client || !pool) {
    dbConnected = false;
    return { configured: true, connected: false, host: redactDbHost(url), error: 'Client unavailable' };
  }

  const startedAt = Date.now();
  try {
    await pool.query('SELECT 1');
    const tables = await pool.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM pg_tables WHERE schemaname = current_schema()'
    );
    dbConnected = true;
    return {
      configured: true,
      connected: true,
      host: redactDbHost(url),
      latencyMs: Date.now() - startedAt,
      tableCount: Number(tables.rows[0]?.count || 0),
    };
  } catch (err) {
    dbConnected = false;
    return {
      configured: true,
      connected: false,
      host: redactDbHost(url),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function connectDatabase(): Promise<boolean> {
  if (!isDatabaseConfigured()) {
    dbConnected = false;
    logger.info('DATABASE_URL not configured; using local JSON storage under SESSION_PATH');
    return false;
  }

  try {
    const client = getPrismaClient();
    if (!client) return false;
    await client.$connect();
    await pool?.query('SELECT 1');
    dbConnected = true;
    logger.info({ host: redactDbHost(process.env.DATABASE_URL!) }, 'PostgreSQL database connected via Prisma');
    return true;
  } catch (err) {
    dbConnected = false;
    logger.warn(
      { err: err instanceof Error ? err.message : err },
      'Could not connect to PostgreSQL; continuing with local JSON storage'
    );
    return false;
  }
}

export async function disconnectDatabase(): Promise<void> {
  dbConnected = false;
  try {
    if (prismaInstance) {
      await prismaInstance.$disconnect();
      prismaInstance = null;
    }
    if (pool) {
      await pool.end();
      pool = null;
    }
    logger.info('Database disconnected');
  } catch (err) {
    logger.error({ err }, 'Error disconnecting from database');
  }
}

export default prisma;
export { prisma };
