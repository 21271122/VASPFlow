import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

test('POTCAR test teardown preserves the inherited DSH home', () => {
  const root = mkdtempSync(join(tmpdir(), 'vfp-cleanup-regression-'));
  const inheritedHome = join(root, 'inherited-home');
  mkdirSync(inheritedHome);
  const sentinel = join(inheritedHome, 'must-survive.txt');
  writeFileSync(sentinel, 'preserve inherited data');
  try {
    const result = spawnSync(process.execPath, [
      '--test', '--test-name-pattern=__teardown_probe_only__',
      fileURLToPath(new URL('./potcar-build.test.mjs', import.meta.url)),
    ], { env: { ...process.env, DSH_HOME: inheritedHome }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(readFileSync(sentinel, 'utf8'), 'preserve inherited data');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
