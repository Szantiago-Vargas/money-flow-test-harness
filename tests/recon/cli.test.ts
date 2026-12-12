import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BUCKET,
  RunRegistry,
  createPool,
  makeAdapter,
  makeSettled,
  writeBatch,
  type Pool,
} from './helpers.js';
import { tamperSettlementMoveCent } from './inject.js';

const execFileAsync = promisify(execFile);

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[], extraEnv: Record<string, string> = {}): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execFileAsync('npx', ['tsx', 'scripts/recon.ts', ...args], {
      cwd: process.cwd(),
      env: { ...process.env, RECON_BATCH_DIR: storageRoot, ...extraEnv },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return { code: err.code ?? -1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

let pool: Pool;
let storageRoot: string;
const runs = new RunRegistry();

beforeAll(async () => {
  pool = createPool();
  storageRoot = await mkdtemp(join(tmpdir(), 'recon-cli-'));
});

afterAll(async () => {
  await runs.cleanAll(pool);
  await pool.end();
  await rm(storageRoot, { recursive: true, force: true });
});

describe('recon CLI exit codes (0 clean / 1 discrepancies / 2 execution error)', () => {
  it('clean batch -> exit 0, report JSON on stdout, logs on stderr', async () => {
    const runId = runs.make('cli-clean');
    await makeSettled(pool, runId);
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);

    const res = await runCli(['--run', runId, '--key', key]);
    expect(res.code).toBe(0);
    const report = JSON.parse(res.stdout) as { status: string; discrepancies: unknown[] };
    expect(report.status).toBe('clean');
    expect(report.discrepancies).toEqual([]);
    expect(res.stderr).toContain('reconciliation.completed');
    expect(res.stdout).not.toContain('reconciliation.completed');
  });

  it('discrepancy batch -> exit 1 with the report on stdout', async () => {
    const runId = runs.make('cli-discrepancy');
    const fixture = await makeSettled(pool, runId);
    await tamperSettlementMoveCent(pool, fixture.auctionId);
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);

    const res = await runCli(['--run', runId, '--key', key]);
    expect(res.code).toBe(1);
    const report = JSON.parse(res.stdout) as {
      status: string;
      discrepancies: Array<{ code: string }>;
    };
    expect(report.status).toBe('discrepancies');
    expect(report.discrepancies.map((d) => d.code)).toEqual(['SETTLEMENT_COMMISSION_MISMATCH']);
  });

  it('missing batch -> exit 2 (execution error, no report on stdout)', async () => {
    const runId = runs.make('cli-missing-batch');
    const res = await runCli(['--run', runId, '--key', 'no-such-batch.ndjson']);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('Batch not found');
    expect(res.stdout).not.toContain('"status"');
  });

  it('bad arguments -> exit 2 with usage on stderr', async () => {
    const res = await runCli([]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('Usage: npm run recon');
  });

  it('DB unreachable -> exit 2 (execution error)', async () => {
    const runId = runs.make('cli-db-down');
    await makeSettled(pool, runId);
    const key = await writeBatch(pool, makeAdapter(storageRoot), runId);

    const res = await runCli(['--run', runId, '--key', key], {
      DATABASE_URL: 'postgresql://moneyflow:moneyflow_local_only@localhost:5999/moneyflow',
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('reconciliation.execution_error');
  });

  // The bucket constant is part of the CLI default; assert it stays stable.
  it('uses the recon-batches bucket by default', () => {
    expect(BUCKET).toBe('recon-batches');
  });
});
