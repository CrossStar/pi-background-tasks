import { TerminalLogView, logColors } from './terminal-log-view.ts';
import { sanitizeDisplay } from './sanitize-display.ts';
import { existsSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { searchLog } from './log-search.ts';
import type { Theme } from '@earendil-works/pi-coding-agent';
import { formatSize } from '@earendil-works/pi-coding-agent';
import {
  Input,
  matchesKey,
  truncateToWidth as tuiTruncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type TUI,
} from '@earendil-works/pi-tui';
import {
  boundedRead,
  compactWhitespace,
  formatCompactNumber,
  formatDuration,
  taskDisplayName,
  truncateChars,
  type BgTaskSnapshot,
} from '../core/common.ts';

export interface TaskManagerTheme {
  fg: Theme['fg'];
}

export type BackgroundTaskForUi = BgTaskSnapshot & { name: string; outputAbsPath: string };
type BgTask = BackgroundTaskForUi;

const STATUS_INTERVAL_MS = 1000;
// Detail-view scrollback reservoir. Larger than the model-facing log cap because
// this is a UI-only read; a local 128KiB tail read per second is negligible and
// gives thousands of lines of scrollback when the user pauses the live tail.
const DETAIL_TAIL_BYTES = 128 * 1024;
const LIST_VISIBLE_ROWS = 14;
const DETAIL_VISIBLE_OUTPUT_LINES = 12;
const LIGHT_BLUE_BORDER = '\x1b[38;2;83;160;215m';
const ANSI_RESET = '\x1b[0m';

// All width calculations must see physical rows, including composed themed text.
function truncateToWidth(text: string, width: number): string {
  return tuiTruncateToWidth(sanitizeDisplay(text, true), width);
}

function formatOutputAge(timestamp: number): string {
  const elapsed = Math.max(0, Date.now() - timestamp);
  return elapsed < 1000 ? '0s' : formatDuration(elapsed);
}

function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString();
}

function formatCount(value: number): string {
  return value.toString();
}

function pluralSuffix(count: number): '' | 's' {
  return count === 1 ? '' : 's';
}

function formatExitCodeText(exitCode: BgTask['exitCode']): string {
  return typeof exitCode === 'number' ? ` exit=${formatCount(exitCode)}` : '';
}

function formatPidText(pid: BgTask['pid']): string {
  return typeof pid === 'number' ? ` · pid ${formatCount(pid)}` : '';
}

/** Render carriage-return progress frames without concatenating stale updates. */
function toOutputLines(content: string): string[] {
  return sanitizeDisplay(content, false, true)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      // A trailing CR only moves the cursor; keep the last frame until new text arrives.
      const frames = line.replace(/\r$/, '').split('\r');
      return sanitizeDisplay(frames[frames.length - 1] ?? '');
    })
    .filter((line, index, array) => line.length > 0 || index < array.length - 1);
}

function padAnsi(value: string, width: number): string {
  return value + ' '.repeat(Math.max(0, width - visibleWidth(value)));
}

function blueBorder(value: string): string {
  return `${LIGHT_BLUE_BORDER}${value}${ANSI_RESET}`;
}

function statusLabel(status: BgTaskSnapshot['status']): string {
  if (status === 'completed') return 'done';
  if (status === 'failed') return 'error';
  if (status === 'killed') return 'stopped';
  return 'running';
}

function statusColor(
  theme: TaskManagerTheme,
  status: BgTaskSnapshot['status'],
  text = statusLabel(status),
): string {
  if (status === 'completed') return theme.fg('success', text);
  if (status === 'failed') return theme.fg('error', text);
  if (status === 'killed') return theme.fg('warning', text);
  return theme.fg('accent', text);
}

function taskAge(task: BgTask, now = Date.now()): string {
  return formatDuration((task.endTime ?? now) - task.startTime);
}

function formatContextDetail(task: BgTask): string {
  const usage = task.contextUsage;
  if (!usage?.contextWindow) return 'not reported by this background task';
  const window = formatCompactNumber(usage.contextWindow);
  if (usage.percent === null || usage.tokens === null) return `unknown tokens / ${window} window`;
  return `${usage.percent.toFixed(1)}% of ${window} window (${formatCompactNumber(usage.tokens)} tokens)`;
}

function formatTokenDetail(task: BgTask): string {
  const usage = task.tokenUsage;
  if (!usage || usage.totalTokens <= 0) return 'not reported by this background task';
  const parts = [
    `input ${formatCompactNumber(usage.input)}`,
    `output ${formatCompactNumber(usage.output)}`,
    `cache read ${formatCompactNumber(usage.cacheRead)}`,
    `cache write ${formatCompactNumber(usage.cacheWrite)}`,
    `total ${formatCompactNumber(usage.totalTokens)}`,
  ];
  return parts.join(' · ');
}

function formatToolDetail(task: BgTask): string {
  const usage = task.toolUsage;
  if (!usage || (usage.total <= 0 && usage.failed <= 0))
    return 'not reported by this background task';
  const byName = Object.entries(usage.byName)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([name, count]) => `${sanitizeDisplay(name)} ${formatCount(count)}`);
  const parts = [`${formatCount(usage.total)} total`];
  if (usage.failed > 0) parts.push(`${formatCount(usage.failed)} failed`);
  parts.push(...byName);
  return parts.join(' · ');
}

function formatModelDetail(task: BgTask): string {
  if (!task.model) return 'not reported by this background task';
  return sanitizeDisplay(task.model);
}

function sortTasksForUi(tasks: BgTask[]): BgTask[] {
  const rank = (task: BgTask) =>
    task.status === 'running' ? 0 : task.status === 'failed' ? 1 : task.status === 'killed' ? 2 : 3;
  return [...tasks].sort((a, b) => {
    const rankDiff = rank(a) - rank(b);
    if (rankDiff !== 0) return rankDiff;
    return (b.endTime ?? b.startTime) - (a.endTime ?? a.startTime);
  });
}

export type TaskManagerResult = 'closed';

export interface StopAllResult {
  stopped: number;
  failures: string[];
}

export interface TaskManagerOptions {
  initialTaskId?: string;
  getTasks: () => BgTask[];
  stopTask: (task: BgTask) => Promise<void>;
  stopAllRunning: () => Promise<StopAllResult>;
  rerunTask: (task: BgTask) => Promise<BgTask>;
  showOutputPath: (task: BgTask) => void;
  copyText?: (text: string) => Promise<void>;
  openOutput?: (task: BgTask) => Promise<void>;
  getHeight?: () => number;
  markSeen: (taskId: string) => void;
  markFinishedSeen: (taskIds: string[]) => void;
  isSeen: (taskId: string) => boolean;
}

export class BackgroundTasksManager implements Component {
  private readonly terminals = new Map<string, TerminalLogView>();
  private clearTerminals(): void { for (const view of this.terminals.values()) view.dispose(); this.terminals.clear(); }
  private async terminalRead(path: string, limit: number, label = '', sourceId = 'primary') {
    const key = JSON.stringify([path, sourceId]);
    try {
      let view = this.terminals.get(key);
      if (!view) { view = new TerminalLogView(); this.terminals.set(key, view); }
      return await view.read(path, Math.max(1, this.renderWidth - 6 - visibleWidth(label)), limit);
    } catch {
      this.terminals.get(key)?.dispose(); this.terminals.delete(key);
      const read = await boundedRead(path, limit, true);
      return { ...read, newLines: read.content.split('\n').length - 1, lines: ['[Terminal rendering unavailable; plain fallback]', ...toOutputLines(read.content)] };
    }
  }
  private commandTask: BgTask | undefined;
  private commandScroll = 0;
  private commandLineCount = 0;
  private get commandRows(): number {
    return Math.max(1, (this.options.getHeight?.() ?? 24) - 7);
  }
  private logBounds: { x: number; y: number; width: number; height: number } | undefined;
  private previewLogTop = 0;
  private mode: 'list' | 'detail' = 'list';
  private failedOnly = false;
  private explicitFilter = false;
  private selectionChanged = true;
  private renderWidth = 118;
  private get listRows(): number {
    if (!this.options.getHeight) return LIST_VISIBLE_ROWS;
    return this.renderWidth < 100 ? 3 : Math.max(3, Math.min(LIST_VISIBLE_ROWS, this.options.getHeight() - 10));
  }
  private get outputRows(): number {
    return this.options.getHeight ? Math.max(3, Math.min(DETAIL_VISIBLE_OUTPUT_LINES, this.options.getHeight() - 17)) : DETAIL_VISIBLE_OUTPUT_LINES;
  }
  private disposed = false;
  private previewId: string | undefined;
  private sourceSelection: string | undefined;
  private reading = false;
  private readGeneration = 0;
  private pendingLines = 0;
  private observedBytes = 0;
  private outputMtime: number | undefined;
  private readonly outputTimes = new Map<string, number>();
  private sampling = false;
  private searchInput: Input | undefined;
  private searchQuery = '';
  private searchOffset: number | undefined;
  private searchController: AbortController | undefined;
  private searchMessage = '';
  private selectedIndex = 0;
  private listScroll = 0;
  private detailTaskId: string | undefined;
  private showHistory = false;
  private detailLines: string[] = [];
  private detailFollow = true;
  private detailScrollTop = 0;
  private tailBytesRead = 0;
  private tailTotalBytes = 0;
  private tailTruncated = false;
  private tailError: string | undefined;
  private actionMessage: string | undefined;
  private confirmStopAllArmed = false;
  private readonly lastBytesByTask = new Map<string, number>();
  private readonly recentActivityByTask = new Map<string, { delta: number; timestamp: number }>();
  private refreshTimer: NodeJS.Timeout;

  constructor(
    private readonly tui: Pick<TUI, 'requestRender'>,
    private readonly theme: TaskManagerTheme,
    private readonly done: (result: TaskManagerResult) => void,
    private readonly options: TaskManagerOptions,
  ) {
    if (options.initialTaskId) {
      this.detailTaskId = options.initialTaskId;
      this.mode = 'detail';
      this.options.markSeen(options.initialTaskId);
      void this.refreshTail();
    } else {
      const allTasks = options.getTasks();
      const hasRunning = allTasks.some((task) => task.status === 'running');
      const hasFinished = allTasks.some((task) => task.status !== 'running');
      if (!hasRunning && hasFinished) this.showHistory = true;
    }
    void this.sampleOutputTimes();
    this.refreshTimer = setInterval(() => {
      void this.sampleOutputTimes();
      void this.refreshTail();
      this.tui.requestRender();
    }, STATUS_INTERVAL_MS);
  }

  dispose(): void {
    this.disposed = true;
    this.clearTerminals();
    this.readGeneration++;
    this.searchController?.abort();
    clearInterval(this.refreshTimer);
  }

  invalidate(): void {
    this.tui.requestRender();
  }

  // Structural event type keeps older Pi versions compatible; newer TUI hosts
  // dispatch normalized, component-local mouse events in fullscreen mode.
  handleMouse(event: { type: string; x: number; y: number; wheelDelta?: number }): { handled: boolean; render: boolean } | undefined {
    const bounds = this.logBounds;
    const delta = event.wheelDelta;
    if (this.disposed || this.searchInput || this.commandTask || event.type !== 'wheel' ||
      delta === undefined || !Number.isFinite(delta) || delta === 0 || !bounds ||
      event.x < bounds.x || event.x >= bounds.x + bounds.width ||
      event.y < bounds.y || event.y >= bounds.y + bounds.height) return undefined;
    this.scrollDetail(Math.sign(delta) * Math.max(1, Math.round(Math.abs(delta))));
    return { handled: true, render: true };
  }

  handleInput(data: string): void {
    if (this.commandTask) {
      if (matchesKey(data, 'escape') || matchesKey(data, 'left') || data === 'v' || data === 'q' || data === 'x') {
        this.commandTask = undefined;
      } else if (data === 'y') {
        void this.fileAction(this.commandTask, 'y');
      } else {
        const maxScroll = Math.max(0, this.commandLineCount - this.commandRows);
        if (matchesKey(data, 'up')) this.commandScroll--;
        if (matchesKey(data, 'down')) this.commandScroll++;
        if (matchesKey(data, 'pageUp')) this.commandScroll -= this.commandRows;
        if (matchesKey(data, 'pageDown')) this.commandScroll += this.commandRows;
        if (matchesKey(data, 'home')) this.commandScroll = 0;
        if (matchesKey(data, 'end')) this.commandScroll = maxScroll;
        this.commandScroll = Math.max(0, Math.min(maxScroll, this.commandScroll));
      }
      this.tui.requestRender();
      return;
    }
    if (this.searchInput) {
      this.searchInput.handleInput(data);
      this.tui.requestRender();
      return;
    }
    const selected = this.mode === 'detail' ? this.detailTask() : this.currentTasks()[this.selectedIndex];
    if (this.mode === 'detail' && selected?.sources?.length && ['[', ']', 'm'].includes(data)) {
      const ids = [undefined, ...selected.sources.filter(source => source.kind !== 'digest' && !source.pattern).map(source => source.id)];
      const index = ids.indexOf(this.sourceSelection);
      this.sourceSelection = data === 'm' ? '*' : ids[(index + (data === '[' ? ids.length - 1 : 1)) % ids.length];
      this.readGeneration++;
      this.detailFollow = true;
      this.detailScrollTop = 0;
      this.searchController?.abort();
      this.searchMessage = '';
      void this.refreshTail();
      this.tui.requestRender();
      return;
    }
    if (data === 'v' && selected) {
      this.commandTask = selected;
      this.commandScroll = 0;
      this.confirmStopAllArmed = false;
      this.actionMessage = undefined;
      this.tui.requestRender();
      return;
    }
    if (data === '/' && selected) {
      this.searchInput = new Input();
      this.searchInput.focused = true;
      this.searchInput.setValue(this.searchQuery);
      this.searchInput.onEscape = () => { this.searchInput = undefined; };
      this.searchInput.onSubmit = (query) => {
        this.searchInput = undefined;
        this.searchQuery = query;
        this.searchOffset = undefined;
        void this.search(1);
      };
      this.tui.requestRender();
      return;
    }
    if ((data === 'n' || data === 'N') && this.searchQuery) {
      void this.search(data === 'n' ? 1 : -1);
      return;
    }
    if (data === 'f') {
      this.searchController?.abort();
      this.searchMessage = '';
      this.detailFollow = true;
      this.pendingLines = 0;
      void this.refreshTail();
      return;
    }
    if (selected && ['y', 'p', 'o'].includes(data)) {
      void this.fileAction(selected, data);
      return;
    }
    if (this.mode === 'list' && ['1', '2', '3'].includes(data)) {
      this.explicitFilter = true;
      this.selectionChanged = true;
      this.failedOnly = data === '3';
      this.showHistory = data !== '1';
      this.selectedIndex = 0;
      this.listScroll = 0;
      this.previewId = undefined;
      this.tui.requestRender();
      return;
    }
    const stopAllKey = data === 'a' || data === 'A' || data === 'K';
    if (!stopAllKey) this.confirmStopAllArmed = false;
    this.actionMessage = undefined;

    if (
      matchesKey(data, 'escape') ||
      data === 'q' ||
      data === 'Q' ||
      data === 'x' ||
      data === 'X'
    ) {
      this.close();
      return;
    }

    if (this.mode === 'detail') {
      this.handleDetailInput(data);
      return;
    }
    this.handleListInput(data);
  }

  render(width: number): string[] {
    this.logBounds = undefined;
    const boxWidth = Math.max(2, Math.min(width, 160));
    const resized = this.renderWidth !== boxWidth;
    this.renderWidth = boxWidth;
    if (resized) void this.refreshTail();
    if (this.commandTask) return this.renderCommand(boxWidth);
    return this.mode === 'detail' ? this.renderDetail(boxWidth) : this.renderList(boxWidth);
  }

  private renderCommand(width: number): string[] {
    const task = this.commandTask;
    if (!task) return this.renderList(width);
    const lines = sanitizeDisplay(task.command, false, true).split('\n').flatMap((line) => wrapTextWithAnsi(sanitizeDisplay(line) || ' ', Math.max(1, width - 4)));
    this.commandLineCount = lines.length;
    this.commandScroll = Math.min(this.commandScroll, Math.max(0, lines.length - this.commandRows));
    const end = Math.min(lines.length, this.commandScroll + this.commandRows);
    return this.frame(
      `Full command: ${taskDisplayName(task)}`,
      this.actionMessage ?? `lines ${this.commandScroll + 1}–${end} of ${lines.length} · wrapped to terminal width`,
      lines.slice(this.commandScroll, end).map((line) => ` ${line}`),
      ' ↑↓ scroll · PgUp/PgDn · Home/End · y copy · Esc back',
      width,
    );
  }

  private close(): void {
    this.dispose();
    this.done('closed');
  }

  private handleListInput(data: string): void {
    this.selectionChanged = true;
    if (data === 'h' || data === 'H') { this.failedOnly = false; this.explicitFilter = false; }
    const tasks = this.currentTasks();
    if (tasks.length === 0) {
      if (matchesKey(data, 'return')) this.close();
      if (data === 'h' || data === 'H') {
        this.showHistory = !this.showHistory;
        this.tui.requestRender();
      }
      return;
    }
    if (matchesKey(data, 'up')) {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1);
      this.ensureSelectionVisible();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'down')) {
      this.selectedIndex = Math.min(tasks.length - 1, this.selectedIndex + 1);
      this.ensureSelectionVisible();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'pageUp')) {
      this.selectedIndex = Math.max(0, this.selectedIndex - this.listRows);
      this.ensureSelectionVisible();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'pageDown')) {
      this.selectedIndex = Math.min(tasks.length - 1, this.selectedIndex + this.listRows);
      this.ensureSelectionVisible();
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'return') || matchesKey(data, 'right')) {
      const task = tasks[this.selectedIndex];
      if (!task) return;
      this.openDetail(task.id);
      return;
    }
    if (data === 'k') {
      const task = tasks[this.selectedIndex];
      if (task) void this.stopTaskFromUi(task);
      return;
    }
    if (data === 'K' || data === 'a' || data === 'A') {
      void this.stopAllFromUi();
      return;
    }
    if (data === 'R') {
      const task = tasks[this.selectedIndex];
      if (task) void this.rerunTaskFromUi(task);
      return;
    }
    if (data === 'c' || data === 'C') {
      const task = tasks[this.selectedIndex];
      if (task) this.showOutputPathFromUi(task);
      return;
    }
    if (data === 'h' || data === 'H') {
      this.showHistory = !this.showHistory;
      this.selectedIndex = 0;
      this.listScroll = 0;
      this.tui.requestRender();
    }
  }

  private handleDetailInput(data: string): void {
    const task = this.detailTask();
    if (matchesKey(data, 'left')) {
      this.clearTerminals();
      this.mode = 'list';
      this.previewId = undefined;
      this.detailTaskId = undefined;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, 'up')) {
      this.scrollDetail(-1);
      return;
    }
    if (matchesKey(data, 'down')) {
      this.scrollDetail(1);
      return;
    }
    if (matchesKey(data, 'pageUp')) {
      this.scrollDetail(-this.outputRows);
      return;
    }
    if (matchesKey(data, 'pageDown')) {
      this.scrollDetail(this.outputRows);
      return;
    }
    if (data === 'r') {
      this.searchController?.abort();
      this.searchMessage = '';
      this.detailFollow = true;
      this.detailScrollTop = 0;
      void this.refreshTail();
      return;
    }
    if (data === 'R' && task) {
      void this.rerunTaskFromUi(task);
      return;
    }
    if (data === 'k' && task) {
      void this.stopTaskFromUi(task);
      return;
    }
    if ((data === 'c' || data === 'C') && task) {
      this.showOutputPathFromUi(task);
    }
  }

  private currentTasks(): BgTask[] {
    const allTasks = this.options.getTasks();
    if (this.failedOnly) return sortTasksForUi(allTasks.filter((task) => task.status === 'failed'));
    let visible = this.showHistory
      ? allTasks
      : allTasks.filter((task) => task.status === 'running');
    if (
      !this.showHistory && !this.explicitFilter &&
      visible.length === 0 &&
      allTasks.some((task) => task.status !== 'running')
    ) {
      this.showHistory = true;
      visible = allTasks;
    }
    return sortTasksForUi(visible);
  }

  private detailTask(): BgTask | undefined {
    return this.options.getTasks().find((task) => task.id === this.detailTaskId);
  }

  private openDetail(taskId: string): void {
    this.clearTerminals();
    this.readGeneration++;
    this.searchController?.abort();
    this.searchMessage = '';
    this.searchOffset = undefined;
    this.pendingLines = 0;
    this.detailTaskId = taskId;
    this.sourceSelection = undefined;
    this.mode = 'detail';
    this.detailLines = [];
    this.detailFollow = true;
    this.detailScrollTop = 0;
    this.tailError = undefined;
    this.options.markSeen(taskId);
    void this.refreshTail();
    this.tui.requestRender();
  }

  private ensureSelectionVisible(): void {
    if (this.selectedIndex < this.listScroll) this.listScroll = this.selectedIndex;
    if (this.selectedIndex >= this.listScroll + this.listRows)
      this.listScroll = this.selectedIndex - this.listRows + 1;
  }

  private async stopTaskFromUi(task: BgTask): Promise<void> {
    if (task.status !== 'running') {
      this.actionMessage = `${taskDisplayName(task)} is ${task.status}; nothing to stop.`;
      this.tui.requestRender();
      return;
    }
    this.actionMessage = `Stopping ${taskDisplayName(task)}…`;
    this.tui.requestRender();
    try {
      await this.options.stopTask(task);
      this.actionMessage = `Stopped ${taskDisplayName(task)}.`;
    } catch (error) {
      this.actionMessage = `Stop failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    this.tui.requestRender();
  }

  private async stopAllFromUi(): Promise<void> {
    const running = this.options.getTasks().filter((task) => task.status === 'running');
    if (running.length === 0) {
      this.actionMessage = 'No running background tasks to stop.';
      this.tui.requestRender();
      return;
    }
    if (!this.confirmStopAllArmed) {
      this.confirmStopAllArmed = true;
      this.actionMessage = `Press a/K again to stop all ${formatCount(running.length)} running task${pluralSuffix(running.length)}.`;
      this.tui.requestRender();
      return;
    }

    this.confirmStopAllArmed = false;
    this.actionMessage = `Stopping ${formatCount(running.length)} running task${pluralSuffix(running.length)}…`;
    this.tui.requestRender();
    try {
      const result = await this.options.stopAllRunning();
      this.actionMessage =
        result.failures.length > 0
          ? `Stopped ${formatCount(result.stopped)}; ${formatCount(result.failures.length)} failed: ${result.failures.join('; ')}`
          : `Stopped ${formatCount(result.stopped)} running task${pluralSuffix(result.stopped)}.`;
    } catch (error) {
      this.actionMessage = `Stop-all failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    this.tui.requestRender();
  }

  private async rerunTaskFromUi(task: BgTask): Promise<void> {
    this.actionMessage = `Rerunning ${taskDisplayName(task)}…`;
    this.tui.requestRender();
    try {
      const rerun = await this.options.rerunTask(task);
      this.showHistory = false;
      const tasks = this.currentTasks();
      const index = tasks.findIndex((candidate) => candidate.id === rerun.id);
      if (index >= 0) {
        this.selectedIndex = index;
        this.ensureSelectionVisible();
      }
      this.actionMessage = `Reran as ${taskDisplayName(rerun)} (${rerun.id}).`;
    } catch (error) {
      this.actionMessage = `Rerun failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    this.tui.requestRender();
  }

  private showOutputPathFromUi(task: BgTask): void {
    this.options.showOutputPath(task);
    this.actionMessage = `Output path shown for ${taskDisplayName(task)}.`;
    this.tui.requestRender();
  }

  /** Scroll the detail output window. Scrolling up pauses the live tail; reaching the bottom resumes it. */
  private scrollDetail(delta: number): void {
    const maxTop = Math.max(0, this.detailLines.length - this.outputRows);
    if (maxTop === 0) return;
    if (this.detailFollow) {
      this.detailFollow = false;
      this.detailScrollTop = maxTop;
    }
    this.detailScrollTop = Math.min(maxTop, Math.max(0, this.detailScrollTop + delta));
    if (this.detailScrollTop >= maxTop) {
      this.detailFollow = true;
      this.detailScrollTop = 0;
      void this.refreshTail();
    }
    this.tui.requestRender();
  }

  private async refreshTail(): Promise<void> {
    const task = this.detailTask();
    if (!task) return;
    if (this.disposed || this.reading) return;
    const generation = this.readGeneration;
    const current = () => !this.disposed && generation === this.readGeneration && task.id === this.detailTaskId;
    this.reading = true;
    try {
      if (this.sourceSelection && task.sources?.length) {
        const sources = task.sources.filter(source => !source.pattern && (this.sourceSelection === '*' || source.id === this.sourceSelection));
        const rows: string[] = [];
        let bytesRead = 0, totalBytes = 0, newLines = 0;
        let truncated = false;
        for (const source of sources) {
          rows.push(`[${source.label}] ${source.cachedAt ? `cached as of ${new Date(source.cachedAt).toISOString()}` : 'local source'} · [ ] switch · m merged`);
          if (source.readError) rows.push(`[${source.label}] refresh error: ${source.readError}`);
          if (source.ranges) rows.push(`[${source.label}] cached ranges ${source.ranges.map(range => `${range.start}..${range.end}`).join(', ')} of ${source.size}; other bytes omitted`);
          try {
            const file = source.mirrorPath ?? (source.location === 'local' ? source.path : undefined);
            if (!file) throw new Error('No cached mirror available');
            const read = await this.terminalRead(file, Math.max(1, Math.floor(DETAIL_TAIL_BYTES / sources.length)), `[${sanitizeDisplay(source.label)}] `, source.id);
            bytesRead += read.bytesRead; totalBytes += read.totalBytes; newLines += read.newLines;
            truncated ||= read.truncated;
            rows.push(...read.lines.map(line => `[${sanitizeDisplay(source.label)}] ${line}`));
          } catch (error) { rows.push(`[${source.label}] ${String(error)}`); }
        }
        if (!current()) return;
        if (!this.detailFollow) { this.pendingLines += newLines; this.tailTotalBytes = totalBytes; return; }
        this.pendingLines = 0;
        this.detailLines = rows.map(row => sanitizeDisplay(row, logColors()));
        this.tailBytesRead = bytesRead; this.tailTotalBytes = totalBytes;
        this.tailTruncated = truncated;
        this.tailError = undefined;
        return;
      }
      if (!existsSync(task.outputAbsPath)) {
        this.detailLines = [];
        this.tailError = `Output file not found: ${task.outputPath}`;
        return;
      }
      const info = await stat(task.outputAbsPath);
      if (!current()) return;
      this.outputMtime = info.mtimeMs;
      if (!this.detailFollow) {
        if (info.size < this.observedBytes) {
          this.tailError = 'Log was truncated; press f to reload.';
          return;
        }
        const file = await open(task.outputAbsPath, 'r');
        try {
          const buffer = Buffer.alloc(Math.min(64 * 1024, info.size - this.observedBytes));
          const read = await file.read(buffer, 0, buffer.length, this.observedBytes);
          if (!current()) return;
          for (const byte of buffer.subarray(0, read.bytesRead)) if (byte === 10) this.pendingLines++;
          this.observedBytes += read.bytesRead;
          this.tailTotalBytes = info.size;
        } finally { await file.close(); }
        return;
      }
      if (!existsSync(task.outputAbsPath)) {
        this.detailLines = [];
        this.tailBytesRead = 0;
        this.tailTotalBytes = 0;
        this.tailTruncated = false;
        this.tailError = `Output file not found: ${task.outputPath}`;
        this.tui.requestRender();
        return;
      }
      const read = await this.terminalRead(task.outputAbsPath, DETAIL_TAIL_BYTES);
      if (!current() || !this.detailFollow) return;
      this.detailLines = read.lines;
      this.observedBytes = read.totalBytes;
      this.pendingLines = 0;
      this.tailBytesRead = read.bytesRead;
      this.tailTotalBytes = read.totalBytes;
      this.tailTruncated = read.truncated;
      this.tailError = undefined;
    } catch (error) {
      if (current()) this.tailError = `Output read failed: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      this.reading = false;
      if (!this.disposed) this.tui.requestRender();
    }
  }

  private async sampleOutputTimes(): Promise<void> {
    if (this.sampling || this.disposed) return;
    this.sampling = true;
    try {
      for (const task of this.options.getTasks()) {
        if (this.disposed) return;
        try { this.outputTimes.set(task.id, (await stat(task.outputAbsPath)).mtimeMs); }
        catch { this.outputTimes.delete(task.id); }
      }
    } finally { this.sampling = false; if (!this.disposed) this.tui.requestRender(); }
  }

  private async fileAction(task: BgTask, key: string): Promise<void> {
    try {
      if (key === 'o') {
        if (!this.options.openOutput) throw new Error('Open file is unavailable in this host. Use c to show its path.');
        await this.options.openOutput(task);
        this.actionMessage = 'Opened full output in the default application.';
      } else {
        if (!this.options.copyText) throw new Error('Clipboard is unavailable in this host.');
        await this.options.copyText(key === 'y' ? task.command : task.outputAbsPath);
        this.actionMessage = key === 'y' ? 'Command copied.' : 'Log path copied.';
      }
    } catch (error) { this.actionMessage = `Action failed: ${String(error)}`; }
    if (!this.disposed) this.tui.requestRender();
  }

  private async search(direction: 1 | -1): Promise<void> {
    const task = this.mode === 'detail' ? this.detailTask() : this.currentTasks()[this.selectedIndex];
    if (!task || !this.searchQuery) return;
    this.searchController?.abort();
    const controller = new AbortController();
    this.searchController = controller;
    this.readGeneration++;
    this.detailTaskId = task.id;
    this.detailFollow = false;
    this.searchMessage = 'Searching full log… Esc closes; f cancels and follows';
    this.tui.requestRender();
    try {
      const from = this.searchOffset === undefined ? (direction === 1 ? 0 : Number.MAX_SAFE_INTEGER)
        : this.searchOffset + (direction === 1 ? 1 : 0);
      const match = await searchLog(task.outputAbsPath, this.searchQuery, from, direction, controller.signal);
      if (this.disposed || controller.signal.aborted) return;
      if (!match) { this.searchMessage = 'No further match · N previous · / new search · f follow'; }
      else {
        this.searchOffset = match.offset;
        this.detailLines = toOutputLines(match.content);
        this.detailScrollTop = 0;
        this.tailError = undefined;
        this.tailTotalBytes = match.totalBytes;
        this.observedBytes = match.totalBytes;
        this.pendingLines = 0;
        this.searchMessage = `Match at byte ${match.offset} · n next · N previous · f follow`;
      }
    } catch (error) {
      if (!controller.signal.aborted) this.searchMessage = `Search failed: ${String(error)}`;
    }
    if (!this.disposed) this.tui.requestRender();
  }

  private preview(task: BgTask | undefined, width: number): string[] {
    if (task?.id !== this.previewId) {
      this.clearTerminals();
      this.previewId = task?.id;
      this.detailTaskId = task?.id;
      this.readGeneration++;
      this.searchController?.abort();
      this.searchMessage = '';
      this.searchOffset = undefined;
      this.detailLines = [];
      this.tailError = undefined;
      this.outputMtime = undefined;
      this.detailFollow = true;
      this.pendingLines = 0;
      this.tailBytesRead = 0;
      void this.refreshTail();
    }
    if (!task) return [' No task selected'];
    const changed = this.outputMtime === undefined ? 'output time unavailable'
      : `last output ${formatOutputAge(this.outputMtime)} ago`;
    const lines = [
      ` ${sanitizeDisplay(taskDisplayName(task))}`,
      ` ${statusLabel(task.status)}${formatExitCodeText(task.exitCode)} · ${taskAge(task)}${formatPidText(task.pid)}`,
      ` ${formatSize(task.bytesWritten)} · ${changed}`,
      ` ${sanitizeDisplay(task.command)}`,
    ];
    if (task.scheduleId) lines.push(` Schedule: ${sanitizeDisplay(task.scheduleId)} · run #${task.runIndex ?? '?'}`);
    if (task.error) lines.push(this.theme.fg('error', ` Error: ${sanitizeDisplay(task.error)}`));
    this.previewLogTop = lines.length + 1;
    lines.push(...this.renderOutputBox(Math.max(4, width - 2)));
    if (this.searchMessage) lines.push(` ${sanitizeDisplay(this.searchMessage)}`);
    return lines;
  }

  private activityLabel(task: BgTask): string {
    if (task.status !== 'running') return '';
    const now = Date.now();
    const previous = this.lastBytesByTask.get(task.id);
    this.lastBytesByTask.set(task.id, task.bytesWritten);
    if (previous !== undefined && task.bytesWritten > previous) {
      const delta = task.bytesWritten - previous;
      this.recentActivityByTask.set(task.id, { delta, timestamp: now });
      return `+${formatSize(delta)} ↑`;
    }
    const recent = this.recentActivityByTask.get(task.id);
    if (recent && now - recent.timestamp < 3000) return `+${formatSize(recent.delta)} ↑`;
    return '';
  }

  private frame(
    title: string,
    subtitle: string,
    body: string[],
    footer: string,
    width: number,
  ): string[] {
    const inner = Math.max(1, width - 2);
    const top = blueBorder(`╭${'─'.repeat(inner)}╮`);
    const bottom = blueBorder(`╰${'─'.repeat(inner)}╯`);
    const row = (content = '') =>
      `${blueBorder('│')}${padAnsi(truncateToWidth(content, inner), inner)}${blueBorder('│')}`;
    const header = this.theme.fg('accent', padAnsi(sanitizeDisplay(` ${title}`), inner));
    const subtitleLine = subtitle
      ? this.theme.fg('accent', padAnsi(sanitizeDisplay(` ${subtitle}`), inner))
      : ' '.repeat(inner);
    const lines = [top, row(header), row(subtitleLine), row()];
    const bodyLimit = this.options.getHeight ? Math.max(1, this.options.getHeight() - 7) : body.length;
    if (this.logBounds) {
      const visibleEnd = 4 + (body.length > bodyLimit ? bodyLimit - 1 : body.length);
      this.logBounds.height = Math.max(0, Math.min(this.logBounds.height, visibleEnd - this.logBounds.y));
    }
    const visibleBody = body.length > bodyLimit
      ? [...body.slice(0, Math.max(0, bodyLimit - 1)), body[body.length - 1] ?? ''] : body;
    for (const line of visibleBody) lines.push(row(line));
    lines.push(row());
    lines.push(row(footer));
    lines.push(bottom);
    return lines;
  }

  private renderList(width: number): string[] {
    const tasks = this.currentTasks();
    if (!this.selectionChanged && this.previewId) {
      const index = tasks.findIndex((task) => task.id === this.previewId);
      if (index >= 0) this.selectedIndex = index;
    }
    this.selectionChanged = false;
    if (this.selectedIndex >= tasks.length) this.selectedIndex = Math.max(0, tasks.length - 1);
    this.ensureSelectionVisible();

    const allTasks = this.options.getTasks();
    const allRunning = allTasks.filter((task) => task.status === 'running').length;
    const historyCount = allTasks.length - allRunning;
    const unseenFailed = allTasks.filter(
      (task) => task.status === 'failed' && !this.options.isSeen(task.id),
    ).length;
    const unseenStopped = allTasks.filter(
      (task) => task.status === 'killed' && !this.options.isSeen(task.id),
    ).length;
    const unseenDone = allTasks.filter(
      (task) => task.status === 'completed' && !this.options.isSeen(task.id),
    ).length;
    const unread = unseenFailed + unseenStopped + unseenDone;
    const subtitleParts = this.showHistory
      ? [`${formatCount(allRunning)} active`, `${formatCount(historyCount)} history`]
      : allRunning > 0
        ? [`${formatCount(allRunning)} active shell${pluralSuffix(allRunning)}`]
        : ['No active shells'];
    if (unseenFailed) subtitleParts.push(`${formatCount(unseenFailed)} failed`);
    if (unseenStopped) subtitleParts.push(`${formatCount(unseenStopped)} stopped`);
    if (unseenDone) subtitleParts.push(`${formatCount(unseenDone)} done`);
    if (unread) subtitleParts.push(`${formatCount(unread)} unread`);
    const subtitle = `${this.failedOnly ? 'Failed' : this.showHistory ? 'All' : 'Running'} · ${subtitleParts.join(' · ')}`;

    const body: string[] = [];
    if (tasks.length === 0) {
      const message =
        allTasks.length === 0
          ? '  No background tasks in this session.'
          : this.showHistory
            ? '  No background tasks in this view.'
            : '  No running background tasks. Press h to show recent history.';
      body.push(this.theme.fg('dim', message));
    } else {
      const maxNameWidth = Math.max(12, width - 78);
      const visible = tasks.slice(this.listScroll, this.listScroll + this.listRows);
      for (let i = 0; i < visible.length; i++) {
        const task = visible[i];
        if (!task) continue;
        const index = this.listScroll + i;
        const selected = index === this.selectedIndex;
        const pointer = selected ? '›' : ' ';
        const unseen = task.status !== 'running' && !this.options.isSeen(task.id);
        const unreadMark = unseen ? this.theme.fg('warning', '●') : ' ';
        const rawName = truncateToWidth(sanitizeDisplay(taskDisplayName(task)), maxNameWidth);
        const name =
          task.status === 'failed'
            ? this.theme.fg('error', rawName)
            : task.status === 'killed'
              ? this.theme.fg('warning', rawName)
              : task.status === 'completed'
                ? this.theme.fg('success', rawName)
                : this.theme.fg('text', rawName);
        const status = statusColor(this.theme, task.status, statusLabel(task.status));
        const runtime = taskAge(task);
        const outputTime = this.outputTimes.get(task.id);
        const outputAge = outputTime === undefined ? 'output ?' : `output ${formatOutputAge(outputTime)} ago`;
        const size = formatSize(task.bytesWritten);

        const activity = this.activityLabel(task);
        const activityText = activity ? ` ${this.theme.fg('warning', activity)}` : '';
        const exit =
          task.status !== 'running' ? this.theme.fg('dim', formatExitCodeText(task.exitCode)) : '';
        let row = ` ${pointer} ${unreadMark} ${task.scheduleId ? '[S] ' : ''}${name} ${this.theme.fg('dim', sanitizeDisplay(task.id))} ${this.theme.fg('dim', '·')} ${status}${exit} ${this.theme.fg('dim', `${runtime} ${size} ${outputAge}`)}${activityText}`;
        if (selected) row = this.theme.fg('accent', padAnsi(truncateToWidth(row, width - 4), width - 4));
        body.push(row);
      }
      if (tasks.length > this.listRows) {
        const firstVisible = formatCount(this.listScroll + 1);
        const lastVisible = formatCount(
          Math.min(tasks.length, this.listScroll + this.listRows),
        );
        const totalVisible = formatCount(tasks.length);
        body.push(
          this.theme.fg('dim', `  Showing ${firstVisible}-${lastVisible} of ${totalVisible}`),
        );
      }
    }
    const preview = this.preview(tasks[this.selectedIndex], width >= 100 ? width - 42 : width - 2);
    if (tasks[this.selectedIndex]) {
      this.logBounds = {
        x: width >= 100 ? 43 : 3,
        y: 4 + this.previewLogTop + (width >= 100 ? 0 : body.length + 1),
        width: Math.max(0, width - (width >= 100 ? 47 : 8)),
        height: this.outputRows,
      };
    }
    if (width >= 100) {
      const listWidth = 38;
      for (let i = 0; i < Math.max(body.length, preview.length); i++) {
        body[i] = padAnsi(truncateToWidth(body[i] ?? '', listWidth), listWidth) + ' │' + (preview[i] ?? '');
      }
    } else {
      body.push(this.theme.fg('dim', ' ── Output preview ──'), ...preview);
    }
    if (this.searchInput) body.push(...this.searchInput.render(Math.max(1, width - 4)));
    if (this.actionMessage) body.push(this.theme.fg('warning', `  ${sanitizeDisplay(this.actionMessage)}`));
    body.push(this.theme.fg('dim', ' 1 running · 2 all · 3 failed · v full command · / search · y copy · p path · o open'));
    return this.frame(
      'bg tasks focused',
      subtitle,
      body,
      ` ${this.theme.fg('dim', `↑/↓ select · Enter logs · k stop · a stop all · h ${this.showHistory ? 'hide' : 'show'} history · R rerun · c path · x close`)}`,
      width,
    );
  }

  private renderDetail(width: number): string[] {
    const task = this.detailTask();
    if (!task) {
      this.mode = 'list';
      return this.renderList(width);
    }
    const name = sanitizeDisplay(taskDisplayName(task));
    const status = statusColor(this.theme, task.status);
    const exit = formatExitCodeText(task.exitCode);
    const body: string[] = [
      ` ${this.theme.fg('toolTitle', 'Name:')} ${this.theme.fg('accent', name)}`,
      ` ${this.theme.fg('toolTitle', 'ID:')} ${this.theme.fg('accent', sanitizeDisplay(task.id))}`,
      ` ${this.theme.fg('toolTitle', 'Status:')} ${status}${this.theme.fg('dim', exit)}`,
      ` ${this.theme.fg('toolTitle', 'Runtime:')} ${taskAge(task)}${this.theme.fg('dim', formatPidText(task.pid))}`,
      ` ${this.theme.fg('toolTitle', 'Started:')} ${formatTime(task.startTime)}${task.endTime ? this.theme.fg('dim', ` · ended ${formatTime(task.endTime)}`) : ''}`,
      ` ${this.theme.fg('toolTitle', 'Output:')} ${this.theme.fg('accent', sanitizeDisplay(task.outputPath))}`,
    ];
    if (task.description && compactWhitespace(task.description) !== compactWhitespace(name)) {
      body.push(
        ` ${this.theme.fg('toolTitle', 'Description:')} ${truncateToWidth(sanitizeDisplay(task.description), width - 16)}`,
      );
    }

    body.push(
      ` ${this.theme.fg('toolTitle', 'Command:')} ${truncateToWidth(sanitizeDisplay(task.command), width - 13)}`,
    );
    if (this.options.getHeight) {
      body.splice(0, body.length,
        ` ${name} · ${status}${exit} · ${taskAge(task)}${formatPidText(task.pid)}`,
        ` ${sanitizeDisplay(task.outputPath)}`,
        ` ${sanitizeDisplay(task.command)}`,
      );
    }
    if (task.scheduleId) body.push(` Schedule: ${sanitizeDisplay(task.scheduleId)} · run #${task.runIndex ?? '?'}`);
    if (task.execution?.kind === 'external') {
      body.push(` Backend: ${sanitizeDisplay(task.execution.id)}`);
      body.push(` Execution cwd: ${sanitizeDisplay(task.execution.cwd ?? 'owned by provider (legacy contract)')}`);
    }
    if (task.isAgent) {
      if (task.model) body.push(` Model: ${formatModelDetail(task)}`);
      if (task.contextUsage?.contextWindow) body.push(` Context: ${formatContextDetail(task)}`);
      if (task.tokenUsage && task.tokenUsage.totalTokens > 0) body.push(` Tokens: ${formatTokenDetail(task)}`);
      if (task.toolUsage && (task.toolUsage.total > 0 || task.toolUsage.failed > 0)) body.push(` Tools: ${formatToolDetail(task)}`);
    }
    if (task.error) body.push(` ${this.theme.fg('error', `Error: ${sanitizeDisplay(task.error)}`)}`);
    body.push('', ` ${this.theme.fg('toolTitle', 'Output tail:')}`);
    this.logBounds = { x: 3, y: 5 + body.length, width: Math.max(0, width - 6), height: this.outputRows };
    body.push(...this.renderOutputBox(width - 4));
    if (this.searchMessage) body.push(` ${sanitizeDisplay(this.searchMessage)}`);
    if (this.searchInput) body.push(...this.searchInput.render(Math.max(1, width - 4)));
    if (this.actionMessage) body.push(this.theme.fg('warning', ` ${sanitizeDisplay(this.actionMessage)}`));
    body.push(' v full command · / search · n/N match · f follow · y copy · p path · o open');
    const subtitle = `${sanitizeDisplay(task.id)} · ${task.status === 'running' ? 'live tail refreshes every second' : 'final output'}`;
    const footer = ` ${this.theme.fg('dim', '↑/↓ scroll · ← list · r refresh · k stop · R rerun · c path · x close')}`;
    return this.frame(`bg: ${truncateChars(name, 64)}`, subtitle, body, footer, width);
  }

  private renderOutputBox(width: number): string[] {
    const inner = Math.max(1, width - 2);
    const top = ` ${blueBorder(`╭${'─'.repeat(inner)}╮`)}`;
    const bottom = ` ${blueBorder(`╰${'─'.repeat(inner)}╯`)}`;
    const row = (content = '') =>
      ` ${blueBorder('│')}${padAnsi(truncateToWidth(content, inner), inner)}${blueBorder('│')}`;
    const lines = [top];
    if (this.tailError) {
      lines.push(row(this.theme.fg('error', sanitizeDisplay(this.tailError))));
    } else if (this.detailLines.length === 0) {
      lines.push(row(this.theme.fg('dim', 'No output yet')));
    } else {
      const maxTop = Math.max(0, this.detailLines.length - this.outputRows);
      const start = this.detailFollow ? maxTop : Math.min(this.detailScrollTop, maxTop);
      const windowLines = this.detailLines.slice(start, start + this.outputRows);
      for (const line of windowLines) lines.push(row(sanitizeDisplay(line, logColors())));
    }
    while (lines.length < this.outputRows + 1) lines.push(row());
    lines.push(bottom);
    lines.push(` ${this.theme.fg('dim', this.outputStatusLine())}`);
    return lines;
  }

  private outputStatusLine(): string {
    const total = this.detailLines.length;
    if (!this.detailFollow && total > 0) {
      const maxTop = Math.max(0, total - this.outputRows);
      const start = Math.min(this.detailScrollTop, maxTop);
      const end = Math.min(total, start + this.outputRows);
      return `paused · ${this.pendingLines} new lines${this.observedBytes < this.tailTotalBytes ? '+' : ''} · lines ${formatCount(start + 1)}\u2013${formatCount(end)} of ${formatCount(total)} · ↑/↓ PgUp/PgDn scroll · ↓ at bottom follows`;
    }
    const suffix = this.tailTruncated ? ` of ${formatSize(this.tailTotalBytes)} · earlier bytes not replayed` : '';
    return `following tail ${formatSize(this.tailBytesRead)}${suffix} · ↑ scroll`;
  }
}
