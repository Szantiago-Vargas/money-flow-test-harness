/* global console, process */
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Story-matrix completeness check (no dependencies).
 *
 * For a suite of ~800 stories this scales as: one row per story ID
 * (US-001…), one invariant per row, and every row must reference real
 * test files in its Test column and a real SQL proof in its SQL column.
 * A row may stay TODO only if it is listed in ALLOWLIST_TODO below with
 * a reason; anything else fails CI.
 */
const ALLOWLIST_TODO = {
  // id: 'reason the coverage does not exist yet'
};

const matrix = readFileSync('docs/story-matrix.md', 'utf8');
const rows = matrix
  .split('\n')
  .filter((line) => /^\| US-\d+/.test(line))
  .map((line) => line.split('|').map((cell) => cell.trim()));

const errors = [];
const ids = [];

for (const cells of rows) {
  const [, id, , testCell = '', sqlCell = ''] = cells;
  ids.push(id);
  const allowed = Object.hasOwn(ALLOWLIST_TODO, id);
  for (const [column, value] of [
    ['test', testCell],
    ['sql', sqlCell],
  ]) {
    if (value.includes('TODO') && !allowed) {
      errors.push(`${id}: ${column} column is TODO without an allowlisted reason`);
    }
    for (const match of value.matchAll(/`((?:tests|e2e|src|docs|migrations)\/[^`]+)`/g)) {
      const token = match[1];
      const target = token.includes('*') ? dirname(token.split('*')[0]) : token;
      if (!existsSync(target)) {
        errors.push(`${id}: referenced path does not exist: ${token}`);
      }
    }
  }
}

const numbers = ids.map((id) => Number(id.slice(3))).sort((a, b) => a - b);
for (let n = numbers[0] ?? 1; n <= (numbers.at(-1) ?? 0); n += 1) {
  if (!numbers.includes(n)) {
    errors.push(`missing story row US-${String(n).padStart(3, '0')} (gap in sequence)`);
  }
}
if (new Set(ids).size !== ids.length) {
  errors.push('duplicate story IDs in matrix');
}

if (errors.length > 0) {
  console.error(`story-matrix check FAILED (${errors.length} problem(s)):`);
  for (const error of errors) {
    console.error(`- ${error}`);
  }
  process.exit(1);
}

console.log(
  `story-matrix check ok: ${ids.length} stories (${ids[0]}..${ids.at(-1)}), all referenced paths exist`,
);
