import { Text, truncateToWidth } from '@earendil-works/pi-tui';
import type { ScheduleRecord, ScheduleResult } from '../persistent/client.ts';
import { sanitizeDisplay } from './sanitize-display.ts';

const clean = (value: unknown) => sanitizeDisplay(String(value ?? ''));
function time(value: number, timezone: string): string {
  if (!Number.isFinite(value) || Math.abs(value) > 8.64e15) return 'unknown';
  try {
    return `${new Intl.DateTimeFormat('en-GB', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(value)} (${clean(timezone)})`;
  } catch { return `${new Date(value).toISOString()} (UTC)`; }
}

export function formatScheduleToolResult(result: { details?: unknown; content?: readonly { type: string; text?: string }[] }, expanded = false, isPartial = false, isError = false): string {
  if (isPartial) return 'Loading schedules…';
  const details = result.details;
  if (!isError && details && typeof details === 'object' && (
    ('records' in details && Array.isArray(details.records)) ||
    ('cron' in details && 'runs' in details && Array.isArray(details.runs)) ||
    ('skipped' in details && typeof details.skipped === 'string') ||
    ('runIndex' in details && typeof details.runIndex === 'number' && 'scheduleId' in details)
  )) {
    try { return formatScheduleResult(details as ScheduleResult, expanded); } catch { /* Host errors can omit or replace structured details. */ }
  }
  const text = (result.content ?? []).filter(part => part.type === 'text' && typeof part.text === 'string').map(part => (part.text ?? '').slice(0, 4096)).join('\n');
  return clean(text).slice(0, 4096) || (isError ? 'Schedule request failed.' : 'No schedule details available.');
}

export function createScheduleView(text: string, tui: { terminal: { rows: number }; requestRender(): void }, theme: { fg(color: 'accent', text: string): string }, keys: { matches(data: string, action: 'tui.select.cancel' | 'tui.select.confirm' | 'tui.select.up' | 'tui.select.down'): boolean }, done: () => void) {
  let offset = 0;
  let lines: string[] = [];
  let height = 10;
  return {
    invalidate() {},
    render(width: number) {
      lines = new Text(text, 0, 0).render(Math.max(1, width));
      height = Math.max(1, tui.terminal.rows - 5);
      offset = Math.min(offset, Math.max(0, lines.length - height));
      return [theme.fg('accent', 'Schedules'), ...lines.slice(offset, offset + height),
        '↑/↓ scroll · Enter/Esc close'].map(line => truncateToWidth(line, Math.max(1, width)));
    },
    handleInput(data: string) {
      if (keys.matches(data, 'tui.select.cancel') || keys.matches(data, 'tui.select.confirm')) { done(); return; }
      if (keys.matches(data, 'tui.select.up')) offset = Math.max(0, offset - 1);
      else if (keys.matches(data, 'tui.select.down')) offset = Math.min(Math.max(0, lines.length - height), offset + 1);
      else return;
      tui.requestRender();
    },
  };
}

export function formatSchedule(record: ScheduleRecord, expanded = true): string {
  const state = record.deleted ? 'deleted' : record.paused ? 'paused' : 'active';
  const latest = record.runs.at(-1);
  const lines = [`${clean(record.name)} · ${clean(record.id).slice(0, 8)} · ${state}`,
    `Cron: ${clean(record.cron)} · ${clean(record.timezone)}`,
    `Next trigger: ${state === 'active' ? time(record.nextTrigger, record.timezone) : 'none'}`,
    `Latest: ${latest ? `#${latest.runIndex} ${clean(latest.status ?? 'claimed; outcome pending')}` : 'no runs'}`];
  if (latest?.diagnostic) lines.push(`Diagnostic: ${clean(latest.diagnostic)}`);
  if (record.failureStreak) lines.push(`Consecutive failures: ${record.failureStreak}`);
  if (expanded) lines.push(`Schedule: ${clean(record.id)}`, `Directory: ${clean(record.cwd)}`,
    ...record.runs.map(run => `Run #${run.runIndex}: ${clean(run.id)} · ${clean(run.status ?? 'claimed; outcome pending')}${run.diagnostic ? ` · ${clean(run.diagnostic)}` : ''}`));
  return lines.join('\n');
}

export function formatScheduleResult(result: ScheduleResult, expanded = true): string {
  if ('records' in result) return [result.records.length ? `${result.records.length} schedules` : 'No schedules in this session.',
    ...result.records.map(record => formatSchedule(record, expanded)),
    ...result.diagnostics.map(d => `Warning: ${typeof d === 'string' ? clean(d) : `${clean(d.scheduleId)}: ${clean(d.message)}`}`)].join('\n\n');
  if ('skipped' in result) return `Run skipped: ${clean(result.skipped)}`;
  if ('cron' in result) return formatSchedule(result, expanded);
  return `Run #${result.runIndex} claimed · ${clean(result.id)}\nSchedule: ${clean(result.scheduleId)}\nOutcome pending${result.diagnostic ? `\nDiagnostic: ${clean(result.diagnostic)}` : ''}`;
}
