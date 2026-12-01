import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSchedulerSettings, writeSchedulerSettings } from '../../src/ui/scheduler-settings.ts';

it('scheduler setting defaults on, persists both choices, and preserves malformed input', () => {
  const root = mkdtempSync(join(tmpdir(), 'scheduler-settings-'));
  const path = join(root, 'settings.json');
  try {
    assert.deepEqual(readSchedulerSettings(path), { enabled: true });
    for (const enabled of [false, true]) {
      writeSchedulerSettings(path, { enabled });
      assert.deepEqual(readSchedulerSettings(path), { enabled });
    }
    writeFileSync(path, '{"enabled":"false"}');
    assert.throws(() => readSchedulerSettings(path), /Invalid scheduler/);
    assert.throws(() => writeSchedulerSettings(path, { enabled: false }), /Invalid scheduler/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
