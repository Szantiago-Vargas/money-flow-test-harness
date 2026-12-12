import { join } from 'node:path';
import { createPool } from '../src/db/pool.js';
import { createReconHandler } from '../src/recon/handler.js';
import { LocalStorageAdapter } from '../src/recon/storage.js';

/**
 * CLI: npm run recon -- --run <test_run_id> --key <batch_key> [--bucket <b>]
 *
 * Exit codes: 0 = clean, 1 = discrepancies found, 2 = execution error
 * (bad arguments, batch not found, DB unreachable, malformed batch).
 * The report JSON goes to stdout; structured log lines go to stderr so
 * they never mix with the report.
 */

function parseArgs(argv: string[]): { run?: string; key?: string; bucket: string } {
  const out: { run?: string; key?: string; bucket: string } = { bucket: 'recon-batches' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = argv[i + 1];
    if (arg === '--run' && value) {
      out.run = value;
      i += 1;
    } else if (arg === '--key' && value) {
      out.key = value;
      i += 1;
    } else if (arg === '--bucket' && value) {
      out.bucket = value;
      i += 1;
    } else {
      out.run = undefined;
      out.key = undefined;
      break;
    }
  }
  return out;
}

async function main(): Promise<number> {
  const { run, key, bucket } = parseArgs(process.argv.slice(2));
  if (!run || !key) {
    console.error(
      'Usage: npm run recon -- --run <test_run_id> --key <batch_key> [--bucket <bucket>]',
    );
    return 2;
  }

  const pool = createPool();
  const storage = new LocalStorageAdapter(
    process.env.RECON_BATCH_DIR ?? join(process.cwd(), '.local-batches'),
  );
  const handler = createReconHandler({ pool, storage });

  try {
    const report = await handler(
      { bucket, key, test_run_id: run },
      {
        requestId: `recon-${run}`,
        logLine: (line) => process.stderr.write(`${line}\n`),
      },
    );
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.status === 'clean' ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      JSON.stringify({
        event: 'reconciliation.execution_error',
        test_run_id: run,
        request_id: `recon-${run}`,
        error: message,
      }),
    );
    return 2;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.exitCode = 2;
  },
);
