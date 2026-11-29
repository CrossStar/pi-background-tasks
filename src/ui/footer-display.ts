export const displayFields = ['running', 'schedules', 'failed', 'stopped', 'done'] as const;
export type DisplayField = typeof displayFields[number];
export type DisplaySettings = Record<DisplayField, boolean>;
export const defaultDisplaySettings: DisplaySettings = { running: true, schedules: true, failed: true, stopped: true, done: true };

export function parseDisplayCommand(current: DisplaySettings, input: string): DisplaySettings {
  const [action, ...rest] = input.trim().split(/\s+/u);
  if (action === 'reset' && rest.length === 0) return { ...defaultDisplaySettings };
  const names = rest.join('').split(',');
  if (!['show', 'hide', 'only'].includes(action ?? '') || names.some(name => !displayFields.includes(name as DisplayField))) {
    throw new Error('Usage: /bg-display show|hide|only running,schedules,failed,stopped,done; /bg-display reset');
  }
  const next = { ...current };
  for (const field of displayFields) {
    if (action === 'only') next[field] = names.includes(field);
    else if (names.includes(field)) next[field] = action === 'show';
  }
  return next;
}

export function formatFooter(counts: Record<Exclude<DisplayField, 'schedules'>, number> & { schedules: number | undefined }, settings: DisplaySettings, focused: boolean, update?: string): string {
  const parts: string[] = [];
  for (const field of displayFields) {
    const count = counts[field];
    if (settings[field] && count !== undefined && count > 0) parts.push(`${count} ${field === 'schedules' && count === 1 ? 'schedule' : field}`);
  }
  if (!parts.length && counts.running === 0) parts.push('idle');
  const visibleFinished = (['failed', 'stopped', 'done'] as const).some(field => settings[field] && counts[field] > 0);
  parts.push(focused ? 'focused' : `Shift↓${visibleFinished ? ' · /bg-clear' : ''}`);
  if (update) parts.push(update);
  return ` bg ${parts.join(' · ')} `;
}
