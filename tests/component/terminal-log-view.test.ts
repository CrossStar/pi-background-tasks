import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, appendFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TerminalLogView } from '../../src/ui/terminal-log-view.ts';
import { sanitizeDisplay } from '../../src/ui/sanitize-display.ts';
const bytes = (text: string) => Buffer.from(text);
const plain = (view: TerminalLogView) => view.lines().map(line => sanitizeDisplay(line)).join('\n');
it('emulates CR, erase and two cursor-up progress bars incrementally', async () => {
  const a = new TerminalLogView(), b = new TerminalLogView();
  try {
    const first = 'first old\nsecond old';
    const second = '\rsecond new\x1b[K\x1b[A\rfirst new\x1b[K';
    await a.feed(bytes(first)); await a.feed(bytes(second));
    await b.feed(bytes(first + second));
    assert.equal(plain(a), 'first new\nsecond new');
    assert.deepEqual(a.lines(), b.lines());
  } finally { a.dispose(); b.dispose(); }
});
it('emits SGR only, preserves process content, and honors NO_COLOR', async () => {
  const view = new TerminalLogView(); const previous = process.env['NO_COLOR'];
  try {
    delete process.env['NO_COLOR'];
    await view.feed(bytes('\x1b]0;secret\x07\x1b[6n\x1b[1;2;3;4;7;38;2;1;2;3;48;5;45m(TaskRunner pid=12) [validation] generated 1/2'));
    const output = view.lines().join('\n');
    assert.match(output, /38;2;1;2;3/);
    assert.equal(output.replace(/\x1b\[[0-9;]*m/g, ''), '(TaskRunner pid=12) [validation] generated 1/2');
    process.env['NO_COLOR'] = '';
    assert.match(view.lines().join('\n'), /38;2;1;2;3/, 'empty NO_COLOR keeps colors');
    process.env['NO_COLOR'] = '1';
    assert.equal(view.lines().join('\n'), plain(view));
  } finally { if (previous === undefined) delete process.env['NO_COLOR']; else process.env['NO_COLOR'] = previous; view.dispose(); }
});
it('reads append-only bytes, bounds initial replay and resets after truncation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'terminal-view-')); const path = join(root, 'log');
  const view = new TerminalLogView();
  try {
    await writeFile(path, 'earlier\nabcdefgh');
    const initial = await view.read(path, 80, 8);
    assert.match(initial.lines[0] ?? '', /not replayed/);
    await appendFile(path, '\rnew\x1b[K');
    await view.read(path, 80);
    assert.equal(plain(view), 'new');
    const idle = await view.read(path, 80);
    assert.equal(idle.newLines, 0);
    assert.equal(idle.bytesRead, idle.totalBytes - 8, 'status reports replayed bytes, not bytes appended this tick');
    await writeFile(path, 'ok'); await view.read(path, 80);
    assert.equal(plain(view), 'ok');
    await writeFile(join(root, 'replacement'), 'replacement file');
    await rename(join(root, 'replacement'), path);
    await view.read(path, 80);
    assert.equal(plain(view), 'replacement file');
  } finally { view.dispose(); await rm(root, {recursive:true, force:true}); }
});
it('skips to the bounded tail when a producer outpaces replay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'terminal-view-')); const path = join(root, 'log');
  const view = new TerminalLogView();
  try {
    await writeFile(path, 'start\n');
    await view.read(path, 80, 8);
    await appendFile(path, `${'x'.repeat(100)}\nlatest`);
    const read = await view.read(path, 80, 8);
    assert.equal(read.truncated, true);
    assert.match(read.lines[0] ?? '', /not replayed/);
    assert.match(plain(view), /latest$/);
  } finally { view.dispose(); await rm(root, {recursive:true, force:true}); }
});
it('keeps independently updated sources isolated and resizes visible rows', async () => {
  const first = new TerminalLogView(), second = new TerminalLogView();
  try {
    first.resize(5); second.resize(20);
    await first.feed(bytes('abcdef')); await second.feed(bytes('other\rnew\x1b[K'));
    assert.equal(plain(first), 'abcde\nf');
    assert.equal(plain(second), 'new');
    first.resize(20);
    assert.equal(plain(first), 'abcde\nf');
    await first.feed(bytes('ghijkl'));
    assert.equal(plain(first), 'abcde\nfghijkl');
  } finally { first.dispose(); second.dispose(); }
});
