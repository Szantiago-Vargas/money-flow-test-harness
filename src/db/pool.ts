import pg from 'pg';

/**
 * Load `.env` when present (local development). Values already set in the
 * real environment (e.g. CI) take precedence and are never overridden.
 */
try {
  process.loadEnvFile();
} catch {
  // No .env file: rely on environment variables / defaults below.
}

/**
 * BIGINT -> JS conversion.
 *
 * The `pg` driver returns BIGINT (OID 20) as a string to avoid silent
 * precision loss. Money code works with JS numbers, so we register a parser
 * that converts to Number — and throws if the value is not a safe integer,
 * instead of silently rounding someone's money. Any column holding a value
 * outside the safe range fails loudly at read time.
 */
pg.types.setTypeParser(20, (value: string) => {
  if (value === null) {
    return null;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`BIGINT value ${value} is not a safe integer and cannot be used as money`);
  }
  return parsed;
});

const DEFAULT_DATABASE_URL = 'postgresql://moneyflow:moneyflow_local_only@localhost:5433/moneyflow';

/** Create a pool. Registering the BIGINT parser above is process-global. */
export function createPool(connectionString?: string): pg.Pool {
  return new pg.Pool({
    connectionString: connectionString ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
  });
}
