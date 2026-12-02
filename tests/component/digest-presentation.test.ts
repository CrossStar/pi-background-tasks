import { it } from 'node:test';
import assert from 'node:assert/strict';
import { formatDigestForDisplay as format } from '../../src/ui/digest-presentation.ts';

it('preserves process wrappers, labels, timestamps, counters and literal ANSI-looking text', () => {
  for (const line of [
    '[trainer.log] [trainer.log] (StopLogitsTaskRunner pid=1708162) 23:33:49 [validation] generated 1600/51713',
    '(TaskRunner pid=123, ip=10.0.0.1) [validation] generated 2/2',
    '(RolloutWorker pid=123) (ActorRolloutRefWorker pid=456)',
    '[36m literal [0m [ERROR] [E123] failure pid=123',
    '[a] [a] [b] ERROR broken',
  ]) assert.equal(format(line), line);
});
it('removes terminal controls without interpreting content', () => {
  assert.equal(format('\x1b[36m[trainer.log] (StopLogitsTaskRunner pid=123)\x1b[0m\x1b]0;title\x07'),
    '[trainer.log] (StopLogitsTaskRunner pid=123)');
});
it('uses latest CR frame and preserves trailing frame and newlines', () => {
  assert.equal(format('old\r23:33:49 [validation] generated 1/2\r\nERROR x\n'),
    '23:33:49 [validation] generated 1/2\nERROR x\n');
});
