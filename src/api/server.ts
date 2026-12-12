import { createPool } from '../db/pool.js';
import { buildApp } from './app.js';

/**
 * HTTP entry point. Tests use buildApp() with fastify.inject() and never
 * need this listener (and never need a network port).
 */
const pool = createPool();
const app = buildApp({ pool });

/**
 * Fail fast if PostgreSQL is unreachable: a clear message and immediate
 * exit beats listening happily and failing every request later (or, under
 * Playwright's webServer, dying as a generic startup timeout).
 */
try {
  const client = await pool.connect();
  client.release();
} catch {
  const runningUrl =
    process.env.DATABASE_URL ??
    'postgresql://moneyflow:***@localhost:5433/moneyflow';
  let target = 'the configured DATABASE_URL';
  try {
    const url = new URL(runningUrl);
    target = `${url.hostname}:${url.port || '5432'}/${url.pathname.replace('/', '')}`;
  } catch {
    // Keep the generic target label; never print credentials.
  }
  console.error(
    `FATAL: PostgreSQL unreachable at ${target}. ` +
      'Start it with `npm run db:up` and apply migrations with `npm run db:migrate`, then retry.',
  );
  await app.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  process.exit(1);
}

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: '0.0.0.0' });

async function shutdown(): Promise<void> {
  await app.close();
  await pool.end();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
