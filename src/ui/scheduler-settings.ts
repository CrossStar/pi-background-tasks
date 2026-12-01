import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
export function readSchedulerSettings(path: string): { enabled: boolean } {
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { enabled: true }; throw error; }
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('enabled' in value) || typeof value.enabled !== 'boolean' || Object.keys(value).length !== 1) throw new Error(`Invalid scheduler settings: ${path}`);
  return { enabled: value.enabled };
}

export function writeSchedulerSettings(path: string, settings: { enabled: boolean }): void {
  // Refuse to overwrite a malformed existing file, including on reset.
  readSchedulerSettings(path);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}
