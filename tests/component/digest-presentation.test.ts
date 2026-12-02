import { it } from 'node:test';
import assert from 'node:assert/strict';
import { formatDigestForDisplay as format } from '../../src/ui/digest-presentation.ts';

it('formats stored validation records with escaped and leftover ANSI', () => {
  for (const color of ['\x1b[36m', '[36m']) {
    assert.equal(format(`[trainer.log] ${color}(StopLogitsTaskRunner pid=1708162)[0m 23:33:49 [validation] generated 1600/51713`), '23:33:49 [评估] 1,600 / 51,713 3.09%');
  }
});
it('preserves diagnostics, unknown records, malformed totals and distinct sources', () => {
  for (const line of ['[ERROR] [E123] failure pid=123', '[123m] identifier', 'allocation COMPLETED; evaluation pending', '23:33:49 [validation] generated 2/0', '23:33:49 [validation] generated 3/2', '23:33:49 [validation] generated 2/no', 'novel error details']) assert.equal(format(line), line);
  assert.equal(format('[a] [a] [b] ERROR broken'), '[a] [b] ERROR broken');
  assert.equal(format('[other.log] 23:33:49 [validation] generated 1/2'), '[other.log] 23:33:49 [评估] 1 / 2 50.00%');
});
it('uses latest CR frame and preserves trailing frame and newlines', () => {
  assert.equal(format('old\r23:33:49 [validation] generated 1/2\r\nERROR x\n'), '23:33:49 [评估] 1 / 2 50.00%\nERROR x\n');
});
it('retains provenance across files, separates metrics, and never infers success at 100%', () => {
  assert.equal(format('[trainer.log] 23:33:49 [validation] generated 2/2\n[retriever.log] ERROR exit=1 duration=9m46s\n23:33:50 loss=0.25'),
    '[trainer.log] 23:33:49 [评估] 2 / 2 100.00%\n[retriever.log] ERROR exit=1 duration=9m46s\n23:33:50 loss=0.25');
  assert.equal(format('23:33:49 [watch] 52863 RUNNING → COMPLETED exit=0 (9m24s)'), '23:33:49 [watch] 52863 RUNNING → COMPLETED exit=0 (9m24s)');
});
