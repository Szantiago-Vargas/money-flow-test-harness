import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

/**
 * Minimal object-storage shape mirroring S3 (bucket/key, get/put/list),
 * with a local filesystem implementation. No AWS SDK, no account: the
 * "bucket" is a directory under a local root, keys are relative paths.
 */
export interface StorageAdapter {
  get(bucket: string, key: string): Promise<string | null>;
  put(bucket: string, key: string, body: string): Promise<void>;
  list(bucket: string, prefix: string): Promise<string[]>;
}

function assertValidBucket(bucket: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bucket) || bucket.includes('..')) {
    throw new Error(`Invalid bucket name: ${bucket}`);
  }
}

function assertValidKey(key: string): void {
  if (
    key.length === 0 ||
    key.startsWith('/') ||
    key.startsWith('\\') ||
    /^[A-Za-z]:/.test(key) ||
    key.split(/[\\/]/).includes('..')
  ) {
    throw new Error(`Invalid storage key: ${key}`);
  }
}

export class LocalStorageAdapter implements StorageAdapter {
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
  }

  private resolveKey(bucket: string, key: string): string {
    assertValidBucket(bucket);
    assertValidKey(key);
    const bucketDir = resolve(this.rootDir, bucket);
    const target = resolve(bucketDir, key);
    if (target !== bucketDir && !target.startsWith(bucketDir + sep)) {
      throw new Error(`Invalid storage key: ${key}`);
    }
    return target;
  }

  async get(bucket: string, key: string): Promise<string | null> {
    const target = this.resolveKey(bucket, key);
    try {
      return await readFile(target, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  async put(bucket: string, key: string, body: string): Promise<void> {
    const target = this.resolveKey(bucket, key);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.tmp-${randomUUID()}`;
    await writeFile(tmp, body, 'utf8');
    await rename(tmp, target);
  }

  async list(bucket: string, prefix: string): Promise<string[]> {
    assertValidBucket(bucket);
    if (prefix.length > 0) {
      assertValidKey(prefix);
    }
    const bucketDir = resolve(this.rootDir, bucket);
    const found: string[] = [];
    async function walk(dir: string): Promise<void> {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return;
        }
        throw error;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const relative = full
            .slice(bucketDir.length + 1)
            .split(sep)
            .join('/');
          if (relative.startsWith(prefix)) {
            found.push(relative);
          }
        }
      }
    }
    await walk(bucketDir);
    return found.sort();
  }
}
