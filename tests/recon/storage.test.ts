import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalStorageAdapter } from '../../src/recon/storage.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function makeAdapter(): Promise<LocalStorageAdapter> {
  const root = await mkdtemp(join(tmpdir(), 'recon-storage-'));
  roots.push(root);
  return new LocalStorageAdapter(root);
}

describe('LocalStorageAdapter', () => {
  it('round-trips put/get and lists keys sorted by prefix', async () => {
    const adapter = await makeAdapter();
    await adapter.put('bucket-a', 'batch-2.ndjson', 'two');
    await adapter.put('bucket-a', 'batch-1.ndjson', 'one');
    await adapter.put('bucket-a', 'other.txt', 'other');

    await expect(adapter.get('bucket-a', 'batch-1.ndjson')).resolves.toBe('one');
    await expect(adapter.get('bucket-a', 'missing.ndjson')).resolves.toBeNull();
    await expect(adapter.list('bucket-a', 'batch-')).resolves.toEqual([
      'batch-1.ndjson',
      'batch-2.ndjson',
    ]);
    await expect(adapter.list('no-such-bucket', '')).resolves.toEqual([]);
  });

  it.each(['../evil.ndjson', '/abs/path.ndjson', 'a/../../evil.ndjson', '..\\evil.ndjson'])(
    'rejects traversal/absolute key %s',
    async (key) => {
      const adapter = await makeAdapter();
      await expect(adapter.put('bucket-a', key, 'x')).rejects.toThrow(/Invalid storage key/);
      await expect(adapter.get('bucket-a', key)).rejects.toThrow(/Invalid storage key/);
    },
  );

  it('rejects invalid bucket names', async () => {
    const adapter = await makeAdapter();
    await expect(adapter.put('..', 'k.ndjson', 'x')).rejects.toThrow(/Invalid bucket/);
    await expect(adapter.put('../escape', 'k.ndjson', 'x')).rejects.toThrow(/Invalid bucket/);
  });
});
