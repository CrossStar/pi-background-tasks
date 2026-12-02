import { sanitizeDisplay } from './sanitize-display.ts';

/** Presentation only: never write this result back to a source or infer task state from it. */
export function formatDigestForDisplay(text: string): string {
  const clean = sanitizeDisplay(text, false, true).replace(/\r\n/g, '\n');
  const sourceLabels = new Set([...clean.matchAll(/^\[([^\]\r\n]+)\]/gm)].map(match => match[1]));
  return clean.split('\n').map(line => {
    const frames = line.replace(/\r$/, '').split('\r');
    let value = frames[frames.length - 1] ?? '';
    // Only recognizable SGR remnants; bracketed errors/identifiers remain literal.
    value = value.replace(/\[(?:0|1|2|3|4|7|22|23|24|27|3[0-7]|39|4[0-7]|49|9[0-7]|10[0-7])m/g, '');
    // Ray's known runner wrapper, including its optional actor address.
    value = value.replace(/\((?:StopLogitsTaskRunner|TaskRunner|RolloutWorker|ActorRolloutRefWorker) pid=\d+(?:, ip=[\d.:]+)?\)\s*/g, '');
    // Collapse identical source labels only; distinct labels retain provenance.
    value = value.replace(/^(\[[^\]\r\n]+\])(?:\s+\1)+\s*/, '$1 ');
    const match = value.match(/^(.*?)(\d{2}:\d{2}:\d{2}) \[validation\] generated (\d+)\/(\d+)\s*$/);
    if (!match) return value;
    const [, prefix = '', time, countText, totalText] = match;
    const count = Number(countText), total = Number(totalText);
    if (!Number.isSafeInteger(count) || !Number.isSafeInteger(total) || total <= 0 || count > total) return value;
    // A sole conventional trainer label is redundant for this known progress record.
    // Other prefixes, including severity and distinct source labels, are preserved.
    const context = sourceLabels.size <= 1 && /^\s*\[trainer\.log\]\s*$/.test(prefix) ? '' : prefix;
    const number = (n: number) => n.toLocaleString('en-US');
    return `${context}${time} [评估] ${number(count)} / ${number(total)} ${(count / total * 100).toFixed(2)}%`;
  }).join('\n');
}
