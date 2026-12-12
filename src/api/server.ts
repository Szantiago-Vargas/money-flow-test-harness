import { createPool } from '../db/pool.js';
import { buildApp } from './app.js';

/**
 * HTTP entry point. Tests use buildApp() with fastify.inject() and never
 * need this listener (and never need a network port).
 */
const pool = createPool();
const app = buildApp({ pool });

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: '0.0.0.0' });

async function shutdown(): Promise<void> {
  await app.close();
  await pool.end();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
