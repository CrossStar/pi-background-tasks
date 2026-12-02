import { sanitizeDisplay } from './sanitize-display.ts';

/** Content-neutral display only; never interpret records or modify source files. */
export function formatDigestForDisplay(text: string): string {
  return sanitizeDisplay(text, false, true).replace(/\r\n/g, '\n').split('\n').map(line => {
    const frames = line.replace(/\r$/, '').split('\r');
    return frames[frames.length - 1] ?? '';
  }).join('\n');
}
