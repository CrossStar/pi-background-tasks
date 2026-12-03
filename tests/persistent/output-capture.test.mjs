import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createOutputCapture, capturedOutputLimit} from '../../src/persistent/shared.mjs';
import {readSourceRange, SourceCursor} from '../../src/persistent/log-sources.mjs';

test('capture drains overflowing output and publishes replaceable tail before final append', () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-'));
 try {
  const file = path.join(dir, 'tail');
  const chunks = [];
  const capture = createOutputCapture(1024, file, chunk => chunks.push(Buffer.from(chunk)));
  const input = Buffer.concat([Buffer.alloc(200000, 65), Buffer.from('final marker')]);
  capture.output(input);
  const cursor = new SourceCursor();
  cursor.read(file);
  const record = {cwd: dir, sources: [{id:'tail',label:'output tail',kind:'file',location:'local',path:file}]};
  const before = readSourceRange(record, 'tail');
  capture.finish();
  const after = readSourceRange(record, 'tail');
  assert.notEqual(before.identity, after.identity);
  assert.equal(cursor.read(file).reset, true);
  const main = Buffer.concat(chunks);
  assert.ok(main.subarray(0,1024).equals(input.subarray(0,1024)));
  assert.ok(main.toString().endsWith('final marker\n'));
  assert.equal(main.toString().split('process kept running').length, 2);
  assert.ok(main.length <= capturedOutputLimit(1024));
  assert.equal(fs.statSync(file).size,1024);
 } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('tail publication failure is a diagnostic and never stops capture', () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-'));
 try {
  // Parent directory missing: every tail write fails.
  const file = path.join(dir, 'missing', 'tail');
  const chunks = [];
  const capture = createOutputCapture(64, file, chunk => chunks.push(Buffer.from(chunk)));
  assert.doesNotThrow(() => capture.output(Buffer.alloc(5000, 66)));
  assert.doesNotThrow(() => capture.finish());
  assert.match(capture.tailError ?? '', /ENOENT/);
  assert.match(capture.diagnostic ?? '', /output truncated: head 64B.*tail file not updated/);
  assert.match(Buffer.concat(chunks).toString(), /output exceeded 64B[\s\S]*omitted\]\n(B+)\n$/);
 } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('a quiet producer still gets its latest tail published', async () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-'));
 try {
  const file = path.join(dir, 'tail');
  const capture = createOutputCapture(16, file, () => {});
  capture.output(Buffer.from('a'.repeat(40)));          // first overflow persists immediately
  capture.output(Buffer.from('LAST-LINE'));             // within 2 s: deferred, then producer goes quiet
  assert.ok(!fs.readFileSync(file, 'utf8').endsWith('LAST-LINE'));
  await new Promise(resolve => setTimeout(resolve, 2300));
  assert.ok(fs.readFileSync(file, 'utf8').endsWith('LAST-LINE'));
  capture.finish();
 } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
