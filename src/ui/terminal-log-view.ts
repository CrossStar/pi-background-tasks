import xterm from '@xterm/headless';
import { open } from 'node:fs/promises';
import { sanitizeDisplay } from './sanitize-display.ts';

/** NO_COLOR applies when present and non-empty (https://no-color.org). */
export const logColors = (): boolean => !process.env['NO_COLOR'];

/** One append-only file stream. No terminal replies are connected to a process. */
export class TerminalLogView {
  private terminal = new xterm.Terminal({ cols: 80, rows: 24, scrollback: 5000, allowProposedApi: true, convertEol: true });
  private offset = 0;
  private identity = '';
  private omitted = 0;
  private closed = false;

  dispose(): void { this.closed = true; this.terminal.dispose(); }
  async feed(bytes: Uint8Array): Promise<void> {
    if (this.closed) return;
    await new Promise<void>(resolve => this.terminal.write(bytes, resolve));
  }
  resize(columns: number): void { this.terminal.resize(Math.max(1, columns), 24); }
  lines(): string[] {
    const buffer = this.terminal.buffer.active;
    const rows: string[] = [];
    for (let y = 0; y < buffer.length; y++) {
      const line = buffer.getLine(y);
      if (!line) continue;
      let text = '', previous = '';
      let end = line.length;
      while (end > 0) {
        const cell = line.getCell(end - 1);
        if (cell && (cell.getChars() || !cell.isBgDefault())) break;
        end--;
      }
      for (let x = 0; x < line.length; x++) {
        const cell = line.getCell(x);
        if (!cell || cell.getWidth() === 0) continue;
        if (x >= end && !cell.getChars() && cell.isBgDefault()) continue;
        const codes = [0];
        if (cell.isBold()) codes.push(1);
        if (cell.isDim()) codes.push(2);
        if (cell.isItalic()) codes.push(3);
        if (cell.isUnderline()) codes.push(4);
        if (cell.isInverse()) codes.push(7);
        for (const foreground of [true, false]) {
          const color = foreground ? cell.getFgColor() : cell.getBgColor();
          const rgb = foreground ? cell.isFgRGB() : cell.isBgRGB();
          const palette = foreground ? cell.isFgPalette() : cell.isBgPalette();
          if (rgb) codes.push(foreground ? 38 : 48, 2, color >> 16 & 255, color >> 8 & 255, color & 255);
          else if (palette) codes.push(foreground ? 38 : 48, 5, color);
        }
        const style = codes.join(';');
        if (style !== previous) { text += `\x1b[${style}m`; previous = style; }
        text += cell.getChars() || ' ';
      }
      rows.push(sanitizeDisplay(text + '\x1b[0m', logColors()));
    }
    while (rows.length && !sanitizeDisplay(rows[rows.length - 1] ?? '').trim()) rows.pop();
    return rows;
  }
  async read(path: string, columns: number, limit = 128 * 1024): Promise<{ lines: string[]; bytesRead: number; totalBytes: number; truncated: boolean; newLines: number }> {
    const file = await open(path, 'r');
    try {
      const info = await file.stat();
      const identity = `${info.dev}:${info.ino}`;
      // Never fall progressively behind a fast producer: skip to the bounded tail instead.
      if (identity !== this.identity || info.size < this.offset || info.size - this.offset > 4 * limit) {
        this.terminal.reset();
        this.identity = identity;
        this.offset = Math.max(0, info.size - limit);
        this.omitted = this.offset;
      }
      this.resize(columns);
      const bytes = Buffer.alloc(Math.min(limit, Math.max(0, info.size - this.offset)));
      const read = await file.read(bytes, 0, bytes.length, this.offset);
      await this.feed(bytes.subarray(0, read.bytesRead));
      this.offset += read.bytesRead;
      const lines = this.lines();
      if (this.omitted) lines.unshift(`[Earlier ${this.omitted} bytes were not replayed]`);
      return { lines, newLines: bytes.subarray(0, read.bytesRead).filter(byte => byte === 10).length, bytesRead: this.offset - this.omitted, totalBytes: info.size, truncated: this.omitted > 0 };
    } finally { await file.close(); }
  }
}
