import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { defaultDisplaySettings, displayFields, type DisplaySettings } from './footer-display.ts';

export function readDisplaySettings(path: string): DisplaySettings {
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...defaultDisplaySettings }; throw error; }
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid display settings: ${path}`);
  const result = { ...defaultDisplaySettings };
  for (const [key, setting] of Object.entries(value)) {
    if (!displayFields.includes(key as keyof DisplaySettings) || typeof setting !== 'boolean') throw new Error(`Invalid display setting: ${key}`);
    result[key as keyof DisplaySettings] = setting;
  }
  return result;
}

export function writeDisplaySettings(path: string, settings: DisplaySettings): void {
  // Refuse to overwrite a malformed existing file, including on reset.
  readDisplaySettings(path);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}
