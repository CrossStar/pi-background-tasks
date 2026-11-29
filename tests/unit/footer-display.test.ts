import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultDisplaySettings, formatFooter, parseDisplayCommand } from '../../src/ui/footer-display.ts';
import { readDisplaySettings, writeDisplaySettings } from '../../src/ui/display-settings.ts';

test('footer schedules and hidden notices preserve truthful running state', () => {
  const counts = { running: 0, schedules: 2, failed: 3, stopped: 0, done: 4 };
  const settings = parseDisplayCommand(defaultDisplaySettings, 'hide failed,done');
  assert.equal(formatFooter(counts, settings, false), ' bg 2 schedules · Shift↓ ');
  assert.equal(formatFooter({ ...counts, schedules: 1 }, settings, false), ' bg 1 schedule · Shift↓ ');
  assert.equal(formatFooter({ ...counts, running: 1, schedules: undefined }, parseDisplayCommand(settings, 'only schedules'), false), ' bg Shift↓ ');
  assert.match(formatFooter(counts, defaultDisplaySettings, false), /\/bg-clear/);
  assert.doesNotMatch(formatFooter(counts, defaultDisplaySettings, true), /\/bg-clear/);
  assert.deepEqual(parseDisplayCommand(settings, 'reset'), defaultDisplaySettings);
  assert.throws(() => parseDisplayCommand(settings, 'hide bogus'));
});

test('settings roundtrip and malformed-file protection', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bg-display-'));
  const path = join(directory, 'settings.json');
  try {
    assert.deepEqual(readDisplaySettings(path), defaultDisplaySettings);
    const settings = parseDisplayCommand(defaultDisplaySettings, 'only running,schedules');
    writeDisplaySettings(path, settings);
    assert.deepEqual(readDisplaySettings(path), settings);
    writeFileSync(path, '{broken');
    assert.throws(() => writeDisplaySettings(path, defaultDisplaySettings));
    assert.equal(readFileSync(path, 'utf8'), '{broken');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
