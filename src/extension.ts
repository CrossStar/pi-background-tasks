import { formatDigestForDisplay } from './ui/digest-presentation.ts';
import { readSchedulerSettings, writeSchedulerSettings } from './ui/scheduler-settings.ts';
import { join } from 'node:path';
import { defaultDisplaySettings, displayFields, formatFooter, parseDisplayCommand } from './ui/footer-display.ts';
import { readDisplaySettings, writeDisplaySettings } from './ui/display-settings.ts';
import { createScheduleView, formatScheduleResult, formatScheduleToolResult } from './ui/schedule-presentation.ts';
import { sanitizeDisplay } from './ui/sanitize-display.ts';
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  Theme,
  ThemeColor,
  ToolRenderResultOptions,
} from '@earendil-works/pi-coding-agent';
import { copyToClipboard, formatSize, getAgentDir } from '@earendil-works/pi-coding-agent';
import { Text, type KeyId } from '@earendil-works/pi-tui';
import { Type, type Static } from 'typebox';
import {
  DEFAULT_LOG_BYTES,
  MAX_LOG_BYTES,
  deriveCompletionDeliveryGuidance,
  deriveTaskNameFromCommand,
  formatSnapshotList,
  formatUpdateSegment,
  isNewerVersion,
  normalizeMaxBytes,
  normalizeTaskName,
  parseBgCommandArgs,
  taskDisplayName,
  truncateChars,
  validateMonitorAttach,
  type BgKillDetails,
  type BgLogsDetails,
  type BgRunDetails,
  type BgStatusDetails,
  type BgTask,
  type BgTaskSnapshot,
  type StartAttestedPiTaskOptions,
  type StartTaskOptions,
} from './core/common.ts';
import {
  fetchLatestVersion,
  readPackageInfo,
  type FetchLatestVersionOptions,
} from './core/update-check.ts';
import {
  BackgroundTaskRegistry,
  acquireProcessRegistry,
  releaseProcessRegistry,
  type BackgroundTaskContext,
} from './core/registry.ts';
import {
  installBackgroundTaskExtensionApi,
  type BackgroundTaskExtensionService,
} from './core/extension-api.ts';
import { persistentRuntimeBundle } from './core/persistent-runtime.ts';
import { completionDeliveryState } from './core/completion-receipt.ts';
import {
  BG_EXECUTION_CHANNEL,
  BG_PERSISTENT_READY_CHANNEL,
  BG_EXECUTION_HOOK_CHANNEL,
  type BackgroundExecutionProvider,
} from './core/execution-backend.ts';
import {
  BackgroundTasksManager,
  type BackgroundTaskForUi,
  type TaskManagerResult,
} from './ui/background-tasks-manager.ts';

/**
 * Project-local Pi background task manager.
 *
 * Scope:
 * - Explicit background shell jobs only: /bg and bg_run spawn commands directly.
 * - No Ctrl+B support for backgrounding an already-running built-in bash tool.
 * - Live tasks are supervised at Pi-process scope so extension reload can hand
 *   them to the replacement runtime. Session replacement and quit still stop them.
 */

const STATUS_INTERVAL_MS = 1000;
const COMMAND_PREVIEW_CHARS = 90;
const GIT_INSTALL_TARGET = 'git:github.com/ismailsaleekh/pi-background-tasks';

const packageInfo = readPackageInfo(new URL('../package.json', import.meta.url), (error) => {
  console.error(`[background-tasks] failed to read package version: ${error.message}`);
});
const PACKAGE_NAME = packageInfo.name ?? 'pi-background-tasks';
const PACKAGE_VERSION = packageInfo.version;

function logSourceGuide(task: BgTask | BgTaskSnapshot): string {
  const clean = (value: string) => truncateChars(sanitizeDisplay(value).replace(/\s+/g, ' '), 512);
  const sources = task.sources ?? [];
  const digest = sources.find(source => source.kind === 'digest');
  const lines = [
    `Logs for ${clean(task.id)}: default view is ${digest ? 'monitor digest' : task.slurm ? 'monitor output (digest source not yet registered)' : 'primary command output (shell stdout/stderr)'}.`,
    ...(sources.some(source => source.id === 'tail') ? ['Output truncated; computation continues normally. Source "tail" contains recent output; the default running view includes it.'] : []),
    `Default read: bg_logs ${JSON.stringify({ taskId: task.id })}`,
    'Registered source IDs (source takes an ID, not a path):',
    ...sources.slice(0, 20).map(source => `- ${clean(source.id)}: ${clean(source.path)}; bg_logs ${JSON.stringify({taskId: task.id, source: clean(source.id)})}`),
    ...(sources.length === 0 ? ['- none; omit source for primary output'] : []),
    ...(sources.length > 20 ? [`... ${sources.length - 20} more sources; inspect structured task.sources.`] : []),
    'UI task detail: [ / ] select sources; m merges sources.',
  ];
  if (task.exitCode != null) lines.push(`Observed ${task.slurm ? 'monitor' : 'executor'} exit code: ${task.exitCode}.`);
  if (task.slurm) lines.push(task.slurm.kind === 'resource_session'
    ? `Monitored object: resource_session job ${clean(task.slurm.jobId)} task-${String(task.slurm.taskNumber)}. This tracks the selected task, not allocation lifetime.`
    : `Monitored object: Slurm allocation ${clean(task.slurm.jobId)}${task.slurm.arrayTaskId === undefined ? '' : ` array task ${task.slurm.arrayTaskId}`}. Slurm state describes the allocation, not internal evaluation. Allocation RUNNING (for example sleep infinity) does not imply evaluation is running. A shell executor exit notification remains authoritative for that shell execution.`);
  return lines.join('\n');
}

function textContent(text: string) {
  return [{ type: 'text' as const, text }];
}

function backgroundTaskContext(ctx: ExtensionContext): BackgroundTaskContext {
  return {
    cwd: ctx.cwd,
    sessionId: ctx.sessionManager.getSessionId(),
    modelRegistry: ctx.modelRegistry,
    model: ctx.model,
  };
}

interface TextToolResult {
  content?: ReadonlyArray<{ type: string; text?: string }>;
}

interface BgToolArgumentRecord {
  readonly command?: unknown;
  readonly name?: unknown;
  readonly description?: unknown;
  readonly isAgent?: unknown;
  readonly timeoutSeconds?: unknown;
  readonly notifyOnCompletion?: unknown;
  readonly triggerOnCompletion?: unknown;
}

interface BgPiAttestedArgumentRecord {
  readonly name?: unknown;
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly prompt?: unknown;
  readonly reportPath?: unknown;
  readonly extraPiArgs?: unknown;
  readonly thinking?: unknown;
  readonly timeoutSeconds?: unknown;
}

function optionalTrimmed(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const BgRunParams = Type.Object({
  kind: Type.Optional(Type.String({enum: ['shell', 'slurm', 'resource_session'], description: 'shell (default) runs command; slurm monitors an existing Slurm job; resource_session monitors one task of a resource_session allocation.'})),
  attach: Type.Optional(Type.Object({
    jobId: Type.String({pattern: '^\\d+$', description: 'Slurm job ID (for resource_session: the allocation job ID).'}),
    arrayTaskId: Type.Optional(Type.Number({minimum: 0, multipleOf: 1, description: 'slurm only: array index.'})),
    logDirectory: Type.Optional(Type.String({description: 'resource_session only, required: absolute allocation log directory (status log_directory).'})),
    taskNumber: Type.Optional(Type.Number({minimum: 1, multipleOf: 1, description: 'resource_session only, required: task number N whose task-N.log and completion record are monitored.'})),
  }, {description: 'Required for slurm and resource_session; forbidden for shell.'})),
  logs: Type.Optional(Type.Object({files: Type.Optional(Type.Array(Type.String())), extra: Type.Optional(Type.Array(Type.String()))})),
  localSlurm: Type.Optional(Type.Boolean({description: 'Explicitly allow a local Slurm installation; never falls back from remote.'})),
  keyPattern: Type.Optional(Type.String({description: 'Case-insensitive digest key-line regular expression.'})),
  name: Type.Optional(Type.String({
    description: 'Short human-readable task name; defaults to the Slurm job id (slurm) or "rs <jobId> task-<N>" (resource_session).',
  })),
  command: Type.Optional(Type.String({ description: 'Shell command; required for shell kind, forbidden for slurm and resource_session' })),
  isAgent: Type.Optional(Type.Boolean({
    description: 'Required for shell commands. Set true only for LLM/agent processes; false for scripts, tests, servers and ordinary commands. Slurm and resource_session monitors always use false.',
  })),
  description: Type.Optional(
    Type.String({ description: 'Optional longer human-readable context for the task' }),
  ),
  timeoutSeconds: Type.Optional(
    Type.Number({ description: 'Optional timeout; task is failed and killed when exceeded' }),
  ),
  notifyOnCompletion: Type.Optional(
    Type.Boolean({
      description:
        'Whether to deliver the durable terminal notification. Default: true; disable only when deliberately taking over completion monitoring.',
    }),
  ),
  triggerOnCompletion: Type.Optional(
    Type.Boolean({
      description:
        'Whether that notification should automatically trigger a follow-up agent turn. Default: true for bg_run; requires notifyOnCompletion.',
    }),
  ),
});

const BgPiAttestedParams = Type.Object({
  name: Type.String({ description: 'Short human-readable name for this attested Pi task.' }),
  provider: Type.String({
    description: 'Exact Pi provider to launch, for example openai-codex or anthropic.',
  }),
  model: Type.String({ description: 'Exact provider-local Pi model id to launch.' }),
  prompt: Type.String({ description: 'Prompt bytes passed as the single user prompt to Pi.' }),
  reportPath: Type.String({
    description:
      'Relative path, inside the task cwd, that the child Pi run must write as its report.',
  }),
  extraPiArgs: Type.Optional(
    Type.Array(
      Type.String({
        description:
          'Additional literal Pi argv entries; mode/provider/model/api-key args are rejected.',
      }),
    ),
  ),
  thinking: Type.Optional(Type.String({ description: 'Optional Pi thinking level argument.' })),
  timeoutSeconds: Type.Optional(
    Type.Number({ description: 'Optional timeout; task is failed and killed when exceeded' }),
  ),
});

const BgStatusParams = Type.Object({
  taskId: Type.Optional(
    Type.String({
      description:
        'Optional task ID or unambiguous prefix. If omitted, all running/recent tasks are returned.',
    }),
  ),
});

const scheduleParams = Type.Object({
  action: Type.String({enum:['create','list','get','pause','resume','delete','run_now']}),
  scheduleId: Type.Optional(Type.String()), cron: Type.Optional(Type.String()), timezone: Type.Optional(Type.String()),
  command: Type.Optional(Type.String()), name: Type.Optional(Type.String()), timeoutSeconds: Type.Optional(Type.Number({minimum:0})),
});
const BgLogsParams = Type.Object({
  source: Type.Optional(Type.String({description: 'Registered source id; defaults to digest when present, otherwise primary output.'})),
  scheduleId: Type.Optional(Type.String({description:'Schedule ID; resolves latest run. Use bg_schedule get for event history.'})),
  taskId: Type.Optional(Type.String({ description: 'Task ID or unambiguous prefix' })),
  maxBytes: Type.Optional(
    Type.Number({
      description: `Maximum bytes to return, capped at ${formatSize(MAX_LOG_BYTES)}. Default: ${formatSize(DEFAULT_LOG_BYTES)}.`,
    }),
  ),
  tail: Type.Optional(
    Type.Boolean({
      description: 'Read the tail of the log when true, head when false. Default: true.',
    }),
  ),
});

const BgKillParams = Type.Object({
  taskId: Type.String({ description: 'Task ID or unambiguous prefix to stop' }),
});

type BgRunParamsValue = Static<typeof BgRunParams>;
type BgPiAttestedParamsValue = Static<typeof BgPiAttestedParams>;

function renderPlainResult(result: TextToolResult, options: ToolRenderResultOptions, theme: Theme) {
  void options;
  void theme;
  const text =
    result.content?.map((part) => (part.type === 'text' ? (part.text ?? '') : '')).join('\n') ?? '';
  return new Text(text, 0, 0);
}

export default function backgroundTasksExtension(pi: ExtensionAPI): void {
  const resolveExecution = (): BackgroundExecutionProvider | undefined => {
    const request: { provider?: BackgroundExecutionProvider; error?: unknown } = {};
    let selected: BackgroundExecutionProvider | undefined;
    let conflict = false;
    Object.defineProperty(request, 'provider', {
      enumerable: true,
      get: () => selected,
      set: (provider: BackgroundExecutionProvider | undefined) => {
        if (selected !== undefined && provider !== selected) conflict = true;
        selected = provider;
      },
    });
    pi.events.emit(BG_EXECUTION_CHANNEL, request);
    if (conflict) throw new Error('Multiple background execution providers');
    if (request.error !== undefined) {
      throw request.error instanceof Error ? request.error : new Error(String(request.error));
    }
    return request.provider;
  };
  let releaseExecutionHook: (() => void) | undefined;
  let releaseReadyHook: (() => void) | undefined;
  let restoreHookGeneration = 0;
  let lastRestoreError: string | undefined;
  let discoveryGeneration = 0;
  let lastDiscoveryError: string | undefined;
  let discoveryRoute: string | undefined;
  function resetDiscovery(): void {
    discoveryGeneration++;
    restoreFailures = 0;
    restoreAfter = 0;
    lastRestoreError = undefined;
    lastDiscoveryError = undefined;
    discoveryRoute = undefined;
  }
  function discoveryKey(ctx: ExtensionContext): string | undefined {
    try { return routeKey(ctx); } catch { return undefined; }
  }
  let restoreFailures = 0;
  let restoreAfter = 0;
  async function restoreRemote(context: ExtensionContext, force = false): Promise<void> {
    if (!force && Date.now() < restoreAfter) return;
    const generation = restoreHookGeneration;
    const route = discoveryKey(context);
    if (discoveryRoute === undefined) discoveryRoute = route;
    const valid = () => generation === restoreHookGeneration && currentCtx === context && discoveryKey(context) === route;
    try {
      await registry.restoreRemoteTasks(backgroundTaskContext(context));
      if (valid()) { restoreFailures = 0; restoreAfter = 0; lastRestoreError = undefined; }
    } catch (error) {
      if (!valid()) return;
      restoreAfter = Date.now() + Math.min(30000, 1000 * 2 ** Math.min(++restoreFailures, 5));
      const message = sanitizeDisplay(error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/gu, ' ').slice(0, 2048);
      if (message === lastRestoreError) return;
      lastRestoreError = message;
      const text = `Remote persistent restore failed: ${message}. Automatic retry pending; /jobs retry retries now.`;
      if (context.hasUI) context.ui.notify(text, 'error');
      else console.error(text);
    }
  }
  const installExecutionHook = () => {
    releaseReadyHook?.();
    const generation = ++restoreHookGeneration;
    releaseReadyHook = pi.events.on(BG_PERSISTENT_READY_CHANNEL, () => {
      const context = currentCtx;
      if (!context) return;
      if (generation === restoreHookGeneration) void restoreRemote(context, true);
    });
    releaseExecutionHook?.();
    releaseExecutionHook = pi.events.on(BG_EXECUTION_HOOK_CHANNEL, (request: unknown) => {
      if (typeof request === 'object' && request !== null) {
        Object.assign(request, { available: true });
        if ('includePersistentRuntime' in request && request.includePersistentRuntime === true) {
          try { Object.assign(request, { runtimeBundle: persistentRuntimeBundle() }); }
          catch (error) { Object.assign(request, { error }); }
        }
      }
    });
  };
  installExecutionHook();
  const seenTaskIds = new Set<string>();
  let currentCtx: ExtensionContext | undefined;

  let dockOpen = false;
  let statusInterval: NodeJS.Timeout | undefined;
  let latestKnownVersion: string | undefined;
  let updateCheckStarted = false;
  let lastUi: ExtensionContext['ui'] | undefined;
  let lastUiSessionId: string | undefined;
  let lastStatus: string | undefined;

  let eventService: BackgroundTaskExtensionService | undefined;
  let registry = new BackgroundTaskRegistry({
    getCompletionDeliveryState: (task) => completionDeliveryState(currentCtx, task),
    resolveExecution,
    onChange: () => {
      updateUi();
    },
    sendCompletionNotification: (message, options) => {
      pi.sendMessage(message, options);
    },
    publishTerminal: (task) => {
      eventService?.publishTerminal(task);
    },
  });
  eventService = installBackgroundTaskExtensionApi({
    events: pi.events,
    registry,
    getContext: () => currentCtx ? backgroundTaskContext(currentCtx) : undefined,
    isShuttingDown: () => registry.isShuttingDown(),
  });

  let displaySettings = { ...defaultDisplaySettings };
  const displayPath = () => join(getAgentDir(), 'background-tasks-ui.json');
  const schedulerPath = () => join(getAgentDir(), 'background-tasks-scheduler.json');
  let schedulerEnabled = true;
  const schedulerDisabled = 'Local scheduler integration is disabled. Existing remote schedules continue unchanged. Use /bg-scheduler on to enable.';
  let scheduleCount: number | undefined;
  let scheduleRoute = '';
  let scheduleGeneration = 0;
  let schedulePending = false;
  let scheduleAt = 0;
  function routeKey(ctx: ExtensionContext): string {
    const provider = resolveExecution();
    return JSON.stringify([ctx.sessionManager.getSessionId(), ctx.cwd, provider ? ['remote', provider.id, provider.cwd] : ['local']]);
  }
  function refreshScheduleCount(force = false): void {
    const ctx = currentCtx;
    if (!ctx || !schedulerEnabled) return;
    let key: string;
    try { key = routeKey(ctx); } catch { scheduleCount = undefined; return; }
    if (key !== scheduleRoute) { scheduleRoute = key; scheduleCount = undefined; scheduleGeneration++; scheduleAt = 0; }
    if (schedulePending || (!force && Date.now() - scheduleAt < 5000)) return;
    schedulePending = true;
    scheduleAt = Date.now();
    const generation = scheduleGeneration;
    void registry.schedule(backgroundTaskContext(ctx), { action: 'list' }).then(result => {
      if (generation === scheduleGeneration && currentCtx && routeKey(currentCtx) === key) {
        scheduleCount = 'records' in result ? result.records.filter(record => !record.deleted).length : undefined;
      }
    }).catch(() => { if (generation === scheduleGeneration) scheduleCount = undefined; })
      .finally(() => {
        schedulePending = false;
        if (scheduleAt === 0) refreshScheduleCount();
        updateUi();
      });
  }

  pi.registerCommand('bg-scheduler', {
    description: 'Enable or disable local scheduler integration: on|off|status',
    handler: async (args, ctx) => {
      const action = args.trim() || 'status';
      if (!['on', 'off', 'status'].includes(action)) { ctx.ui.notify('Usage: /bg-scheduler on|off|status', 'error'); return; }
      try {
        if (action !== 'status') {
          const enabled = action === 'on';
          writeSchedulerSettings(schedulerPath(), { enabled });
          schedulerEnabled = enabled;
          scheduleGeneration++;
          scheduleCount = undefined;
          scheduleAt = 0;
          resetDiscovery();
          updateUi();
        }
        ctx.ui.notify(schedulerEnabled ? 'Local scheduler integration is enabled.' : schedulerDisabled, 'info');
      } catch (error) { ctx.ui.notify(String(error), 'error'); }
    },
  });

  pi.registerCommand('bg-display', {
    description: 'Choose footer categories: show|hide|only <comma-separated fields>, or reset',
    handler: async (args, ctx) => {
      try {
        if (!args.trim()) {
          ctx.ui.notify(displayFields.map(field => `${field}: ${displaySettings[field] ? 'shown' : 'hidden'}`).join('\n') + '\nUsage: /bg-display show|hide|only running,schedules,failed,stopped,done; /bg-display reset', 'info');
          return;
        }
        const next = parseDisplayCommand(readDisplaySettings(displayPath()), args);
        writeDisplaySettings(displayPath(), next);
        displaySettings = next;
        updateUi(ctx);
        ctx.ui.notify('Background footer display settings saved.', 'info');
      } catch (error) { ctx.ui.notify(String(error), 'error'); }
    },
  });

  function unseenFinishedTasks(): BgTask[] {
    return registry
      .allTasks()
      .filter((task) => task.status !== 'running' && !seenTaskIds.has(task.id));
  }

  function clearFinishedNotices(ctx = currentCtx): number {
    const unseen = unseenFinishedTasks();
    for (const task of unseen) seenTaskIds.add(task.id);
    updateUi(ctx);
    return unseen.length;
  }

  function notifyClearFinishedNotices(ctx: ExtensionContext): void {
    currentCtx = ctx;
    const cleared = clearFinishedNotices(ctx);
    if (!ctx.hasUI) return;
    ctx.ui.notify(
      cleared > 0
        ? `Cleared ${String(cleared)} finished background task notice${cleared === 1 ? '' : 's'}.`
        : 'No finished background task notices to clear.',
      cleared > 0 ? 'info' : 'warning',
    );
  }

  function updateUi(ctx = currentCtx): void {
    if (registry.isShuttingDown() || !ctx) return;
    try {
      if (!ctx.hasUI) {
        lastUi = undefined;
        return;
      }
      const sessionId = ctx.sessionManager.getSessionId();
      if (lastUi !== ctx.ui || lastUiSessionId !== sessionId) {
        // Clear the legacy widget once per UI/session, not on every status tick.
        ctx.ui.setWidget('background-tasks', undefined);
        lastUi = ctx.ui;
        lastUiSessionId = sessionId;
        lastStatus = undefined;
      }
      try {
        if (schedulerEnabled && routeKey(ctx) !== scheduleRoute) { scheduleCount = undefined; scheduleAt = 0; }
      } catch { scheduleCount = undefined; }
      const allTasks = registry.allTasks();
      const running = allTasks.filter((task) => task.status === 'running');
      const unseenFailed = allTasks.filter(
        (task) => task.status === 'failed' && !seenTaskIds.has(task.id),
      );
      const unseenStopped = allTasks.filter(
        (task) => task.status === 'killed' && !seenTaskIds.has(task.id),
      );
      const unseenDone = allTasks.filter(
        (task) => task.status === 'completed' && !seenTaskIds.has(task.id),
      );
      const label = formatFooter({ running: running.length, schedules: schedulerEnabled ? scheduleCount : undefined, failed: unseenFailed.length, stopped: unseenStopped.length, done: unseenDone.length }, displaySettings, dockOpen, formatUpdateSegment(latestKnownVersion, PACKAGE_VERSION ?? ''));
      const status = ctx.ui.theme.fg('accent', label);
      if (status !== lastStatus) {
        ctx.ui.setStatus('background-tasks', status);
        lastStatus = status;
      }
    } catch (error) {
      console.error(
        `[background-tasks] UI update failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      currentCtx = undefined;
    }
  }

  async function startTask(
    ctx: ExtensionContext,
    command: string,
    options: StartTaskOptions = {},
  ): Promise<BgTask> {
    currentCtx = ctx;
    return registry.startTask(backgroundTaskContext(ctx), command, options);
  }

  async function startAttestedPiTask(
    ctx: ExtensionContext,
    options: StartAttestedPiTaskOptions,
  ): Promise<BgTask> {
    currentCtx = ctx;
    return registry.startAttestedPiTask(backgroundTaskContext(ctx), options);
  }

  async function openTaskManager(
    ctx: ExtensionCommandContext | ExtensionContext,
    initialTaskId?: string,
  ): Promise<void> {
    currentCtx = ctx;
    if (!ctx.hasUI) {
      ctx.ui.notify(
        'Background task manager requires an interactive Pi UI. Use /jobs, /logs, or the bg_status/bg_logs tools in non-interactive mode.',
        'error',
      );
      return;
    }
    dockOpen = true;
    updateUi(ctx);
    try {
      await ctx.ui.custom<TaskManagerResult>(
        (tui, theme, _keybindings, done) => {
          const managerOptions = {
            getTasks: () => registry.allTasks(),
            getHeight: () => Math.max(12, Math.floor(tui.terminal.rows * 0.85) - 2),
            copyText: copyToClipboard,
            openOutput: async (task: BackgroundTaskForUi) => {
              const command = process.platform === 'win32' ? 'powershell.exe'
                : process.platform === 'darwin' ? 'open' : 'xdg-open';
              const args = process.platform === 'win32'
                ? ['-NoProfile', '-NonInteractive', '-Command', `Invoke-Item -LiteralPath '${task.outputAbsPath.replace(/'/g, "''")}'`]
                : [task.outputAbsPath];
              const result = await pi.exec(command, args, { timeout: 10000 });
              if (result.code !== 0) throw new Error(result.stderr || `Open file exited ${result.code}`);
            },
            stopTask: async (task: BackgroundTaskForUi) => {
              await registry.stopTask(registry.resolveTask(task.id), 'user');
              updateUi(ctx);
            },
            stopAllRunning: async () => {
              const result = await registry.stopAllRunning('user');
              updateUi(ctx);
              return result;
            },
            rerunTask: async (task: BackgroundTaskForUi) => {
              if (task.execution?.kind === 'external') {
                throw new Error('External tasks cannot be rerun from the dock; submit a new bg_run after selecting the intended backend and cwd.');
              }
              const rerunOptions: StartTaskOptions = {
                name: taskDisplayName(task),
                isAgent: task.isAgent,
                notifyOnCompletion: true,
                triggerOnCompletion: false,
              };
              if (task.description !== undefined) rerunOptions.description = task.description;
              if (task.timeoutSeconds !== undefined)
                rerunOptions.timeoutSeconds = task.timeoutSeconds;
              const rerun = await startTask(ctx, task.command, rerunOptions);
              updateUi(ctx);
              return rerun;
            },
            showOutputPath: (task: BackgroundTaskForUi) => {
              ctx.ui.notify(
                `Output path for ${taskDisplayName(task)} (${task.id}):\n${task.outputPath}`,
                'info',
              );
            },
            markSeen: (taskId: string) => {
              seenTaskIds.add(taskId);
              updateUi(ctx);
            },
            markFinishedSeen: (taskIds: string[]) => {
              for (const taskId of taskIds) seenTaskIds.add(taskId);
              updateUi(ctx);
            },
            isSeen: (taskId: string) => seenTaskIds.has(taskId),
          };
          if (initialTaskId)
            return new BackgroundTasksManager(tui, theme, done, {
              ...managerOptions,
              initialTaskId,
            });
          return new BackgroundTasksManager(tui, theme, done, managerOptions);
        },
        {
          overlay: true,
          overlayOptions: {
            anchor: 'bottom-center',
            width: '96%',
            minWidth: 32,
            maxHeight: '85%',
            margin: { bottom: 1, left: 1, right: 1 },
          },
        },
      );
    } finally {
      dockOpen = false;
      updateUi(ctx);
    }
  }

  pi.registerMessageRenderer<BgTaskSnapshot>(
    'background-task-notification',
    (message, _options, theme) => {
      const task = message.details;
      const status = task?.status ?? 'completed';
      const color: ThemeColor =
        status === 'completed'
          ? 'success'
          : status === 'failed'
            ? 'error'
            : status === 'killed'
              ? 'warning'
              : 'accent';
      const id = task?.id ?? 'background task';
      const name = task ? taskDisplayName(task) : 'Background task';
      const output = task?.outputPath ? `\n${theme.fg('dim', `Output: ${task.outputPath}`)}` : '';
      const error = task?.error ? `\n${theme.fg('error', task.error)}` : '';
      return new Text(
        `${theme.fg(color, `[bg ${status}]`)} ${theme.fg('accent', name)} ${theme.fg('dim', `(${id})`)}${output}${error}`,
        0,
        0,
      );
    },
  );

  async function scheduleUpdateCheck(): Promise<void> {
    if (updateCheckStarted) return;
    updateCheckStarted = true;
    const env = process.env;
    if (env['PI_BG_DISABLE_UPDATE_CHECK'] === '1') return;
    if (env['PI_OFFLINE'] === '1') return;
    if (!PACKAGE_VERSION) return;
    const options: FetchLatestVersionOptions = {
      packageName: PACKAGE_NAME,
      onError: (error) => {
        console.error(`[background-tasks] update check skipped: ${error.message}`);
      },
    };
    const registryUrl = env['PI_BG_REGISTRY_URL'];
    if (registryUrl) options.registryUrl = registryUrl;
    const latest = await fetchLatestVersion(options);
    if (latest && isNewerVersion(latest, PACKAGE_VERSION)) {
      latestKnownVersion = latest;
      updateUi();
    }
  }

  pi.on('session_start', async (_event, ctx) => {
    resetDiscovery();
    scheduleGeneration++;
    scheduleCount = undefined;
    scheduleAt = 0;
    try { schedulerEnabled = readSchedulerSettings(schedulerPath()).enabled; }
    catch (error) { schedulerEnabled = false; if (ctx.hasUI) ctx.ui.notify(String(error), 'error'); }
    try { displaySettings = readDisplaySettings(displayPath()); }
    catch (error) { if (ctx.hasUI) ctx.ui.notify(`Could not load background display settings: ${String(error)}`, 'error'); }
    lastUi = undefined;
    installExecutionHook();
    const taskCtx = backgroundTaskContext(ctx);
    if (registry.isShuttingDown() || !registry.matchesSession(taskCtx)) {
      registry.detachHost();
      registry = new BackgroundTaskRegistry({ resolveExecution, getCompletionDeliveryState: (task) => completionDeliveryState(currentCtx, task), sendCompletionNotification: (message, options) => pi.sendMessage(message, options) });
    }
    registry = acquireProcessRegistry(taskCtx, registry);
    registry.setExecutionResolver(resolveExecution);
    registry.setShuttingDown(false);
    currentCtx = ctx;
    await registry.ensureRuntimeDir(taskCtx);
    await registry.restoreTerminalTasks(taskCtx);
    try {
      await registry.restoreDurableTasks(taskCtx);
      await restoreRemote(ctx, true);
    } catch (error) {
      const message = `Could not restore persistent background tasks: ${error instanceof Error ? error.message : String(error)}`;
      console.error(message);
      if (ctx.hasUI) ctx.ui.notify(message, 'error');
    }
    eventService?.close();
    eventService = installBackgroundTaskExtensionApi({
      events: pi.events,
      registry,
      getContext: () => currentCtx ? backgroundTaskContext(currentCtx) : undefined,
      isShuttingDown: () => registry.isShuttingDown(),
    });
    registry.rebindHost({
      getCompletionDeliveryState: (task) => completionDeliveryState(currentCtx, task),
      resolveExecution,
      onChange: () => {
        updateUi();
      },
      sendCompletionNotification: (message, options) => {
        pi.sendMessage(message, options);
      },
      publishTerminal: (task) => {
        eventService?.publishTerminal(task);
      },
    });
    updateUi(ctx);
    if (statusInterval) clearInterval(statusInterval);
    let discovering = false;
    let discoveryAt = 0;
    refreshScheduleCount(true);
    statusInterval = setInterval(() => {
      refreshScheduleCount();
      updateUi();
      if ((schedulerEnabled || restoreFailures > 0) && !discovering && currentCtx && Date.now() - discoveryAt >= 5000) {
        discovering = true; discoveryAt = Date.now();
        const owner = currentCtx;
        const key = discoveryKey(owner);
        if (key !== undefined && key !== discoveryRoute) {
          discoveryRoute = key;
          restoreAfter = 0;
          restoreFailures = 0;
          lastRestoreError = undefined;
          lastDiscoveryError = undefined;
          discoveryGeneration++;
        }
        const generation = discoveryGeneration;
        const context = backgroundTaskContext(owner);
        const isCurrent = () => generation === discoveryGeneration && currentCtx === owner
          && discoveryKey(owner) === key;
        void Promise.all([schedulerEnabled ? registry.restoreDurableTasks(context) : Promise.resolve(), restoreRemote(owner)])
          .then(() => { if (isCurrent()) lastDiscoveryError = undefined; })
          .catch(error => {
            if (!isCurrent()) return;
            const message = sanitizeDisplay(error instanceof Error ? error.message : String(error))
              .replace(/[\r\n]+/gu, ' ').slice(0, 2048);
            if (message === lastDiscoveryError) return;
            lastDiscoveryError = message;
            const text = `Scheduled task discovery failed: ${message}`;
            if (owner.hasUI) owner.ui.notify(text, 'error');
            else console.error(text);
          })
          .finally(() => { discovering = false; });
      }
    }, STATUS_INTERVAL_MS);
    // One-shot, non-blocking: never awaited on the session-start path or the status tick.
    void scheduleUpdateCheck();
  });

  pi.on('session_shutdown', async (event, ctx) => {
    resetDiscovery();
    restoreHookGeneration++;
    scheduleGeneration++;
    scheduleCount = undefined;
    releaseExecutionHook?.();
    releaseExecutionHook = undefined;
    releaseReadyHook?.();
    releaseReadyHook = undefined;
    currentCtx = undefined;
    lastUi = undefined;
    if (statusInterval) {
      clearInterval(statusInterval);
      statusInterval = undefined;
    }
    if (event.reason === 'reload') {
      registry.detachHost();
      eventService?.close();
      eventService = undefined;
      return;
    }

    registry.setShuttingDown(true);
    try {
      const running = registry.allTasks().filter((task) => task.status === 'running');
      const failures: string[] = [];
      await Promise.all(
        running.map(async (task) => {
          try {
            await registry.stopTask(task, 'shutdown', 'Killed during Pi session shutdown');
          } catch (error) {
            const message = `${task.id}: ${error instanceof Error ? error.message : String(error)}`;
            failures.push(message);
            console.error(`[background-tasks] shutdown cleanup failed for ${message}`);
          }
        }),
      );
      if (failures.length > 0 && ctx.hasUI) {
        ctx.ui.notify(`Background task cleanup failed:\n${failures.join('\n')}`, 'error');
      }
    } finally {
      releaseProcessRegistry(backgroundTaskContext(ctx), registry);
      registry.detachHost();
      eventService?.close();
      eventService = undefined;
    }
  });

  const schedule = async (params: {action:string; scheduleId?:string; cron?:string; timezone?:string; command?:string; name?:string; timeoutSeconds?:number}, ctx: ExtensionContext) => {
    if (!schedulerEnabled) throw new Error(schedulerDisabled);
    if ('isAgent' in params && params.isAgent === true) throw new Error('Schedules support ordinary shell only');
    const request = {action:params.action, scheduleId:params.scheduleId, cron:params.cron, timezone:params.timezone,
      ...(params.action === 'create' ? {launch:{cwd:ctx.cwd, name:params.name ?? 'Scheduled command', command:params.command ?? '', shell:process.env['SHELL'] ?? '/bin/sh', args:['-c',params.command ?? ''], timeoutSeconds:params.timeoutSeconds ?? 0,maxOutputBytes:20971520}} : {})};
    const result = await registry.schedule(backgroundTaskContext(ctx), request as Parameters<typeof registry.schedule>[1]);
    scheduleGeneration++;
    scheduleCount = undefined;
    scheduleAt = 0;
    refreshScheduleCount(true);
    return result;
  };
  pi.registerTool({name:'bg_schedule',label:'Background Schedules',description:'Manage durable ordinary shell schedules. Five-field cron; UTC default; skip overlap; failure-only notifications without automatic turns. No agents.',parameters:scheduleParams,
    renderCall(args) { return new Text(`bg_schedule ${sanitizeDisplay(args.action ?? '')} ${sanitizeDisplay(args.scheduleId ?? args.name ?? '')}`, 0, 0); },
    renderResult(result, {expanded, isPartial}) { return new Text(formatScheduleToolResult(result, expanded, isPartial, 'isError' in result && result.isError === true), 0, 0); },
    async execute(_id, params, _signal, _update, ctx) { const result = await schedule(params,ctx); return {content:textContent(JSON.stringify(result,null,2)),details:result}; }
  });
  const showSchedules = async (result: Awaited<ReturnType<typeof schedule>>, ctx: ExtensionContext) => {
    const text = formatScheduleResult(result, !('records' in result));
    if (ctx.mode !== 'tui') { ctx.ui.notify(text, 'info'); return; }
    await ctx.ui.custom<void>((tui, theme, keys, done) => createScheduleView(text, tui, theme, keys, done));
  };
  pi.registerCommand('schedules',{description:'List durable schedules in this session',handler:async (_args,ctx)=>{try {await showSchedules(await schedule({action:'list'},ctx),ctx);} catch(e){ctx.ui.notify(String(e),'error');}}});
  pi.registerCommand('schedule',{description:'Manage schedules: /schedule <JSON bg_schedule arguments>',handler:async (args,ctx)=>{try {if (!schedulerEnabled) throw new Error(schedulerDisabled); await showSchedules(await schedule(JSON.parse(args),ctx),ctx);} catch(e){ctx.ui.notify(String(e),'error');}}});

  pi.registerCommand('bg', {
    description:
      'Start a shell command as a tracked background task: /bg [--agent] [--name "Task name"] <command>',
    handler: async (args, ctx) => {
      try {
        const parsed = parseBgCommandArgs(args);
        const taskOptions: StartTaskOptions = {
          isAgent: parsed.isAgent,
          notifyOnCompletion: true,
          triggerOnCompletion: false,
        };
        if (parsed.name !== undefined) taskOptions.name = parsed.name;
        const task = await startTask(ctx, parsed.command, taskOptions);
        ctx.ui.notify(
          `Started ${taskDisplayName(task)} (${task.id})\nOutput: ${task.outputPath}\nCommand: ${task.command}`,
          'info',
        );
      } catch (error) {
        ctx.ui.notify(
          `Background task failed to start: ${error instanceof Error ? error.message : String(error)}`,
          'error',
        );
      }
    },
  });

  pi.registerCommand('tasks', {
    description: 'Open the Claude-like background task manager UI',
    handler: async (args, ctx) => {
      const taskId = optionalTrimmed(args);
      await openTaskManager(ctx, taskId);
    },
  });

  pi.registerCommand('bg-tasks', {
    description: 'Open the background task manager UI',
    handler: async (args, ctx) => {
      const taskId = optionalTrimmed(args);
      await openTaskManager(ctx, taskId);
    },
  });

  pi.registerTool({
    name: 'bg_forget',
    label: 'Background Forget',
    description: 'Forget one terminal local task or persistent remote monitor by exact full ID without stopping any process. Historical logs are retained.',
    promptSnippet: 'Forget one terminal local task or persistent remote monitor without stopping any process',
    promptGuidelines: [
      'Use bg_forget when the user requests removal of local monitoring, with the exact full task ID from bg_status.',
      'bg_forget never stops remote execution. Use force only to explicitly remove an unconfirmed admission from memory; it does not bypass ownership or identity checks.',
    ],
    parameters: Type.Object({
      taskId: Type.String({ minLength: 1, description: 'Exact full task ID; prefixes are not accepted.' }),
      force: Type.Optional(Type.Boolean({ description: 'Remove an unconfirmed admission from memory only; later discovery may restore monitoring.' })),
    }),
    async execute(_toolCallId, params, _signal, _update, ctx) {
      const task = await registry.forgetTask(backgroundTaskContext(ctx), params.taskId, { force: params.force ?? false });
      updateUi(ctx);
      const message = `Forgot local monitoring for ${task.id}. ${task.execution?.kind === 'external' ? 'This does not stop the remote task.' : 'Terminal local task removed; no process was stopped.'} Historical logs are retained.${task.admissionForgotten ? ' Unconfirmed admission removed from memory only; no durable exclusion was written. Later discovery of a real remote record may restore monitoring.' : ''}`;
      return { content: textContent(message), details: { task, message } };
    },
    renderResult: renderPlainResult,
  });

  pi.registerCommand('bg_forget', {
    description: 'Forget one terminal local task or persistent remote monitor by exact ID without stopping any process',
    handler: async (args, ctx) => {
      const [id, flag, ...extra] = args.trim().split(/\s+/);
      if (!id || id === '--force' || (flag !== undefined && flag !== '--force') || extra.length) {
        ctx.ui.notify('Usage: /bg_forget <exact-task-id> [--force]. Forgetting monitoring does not stop the remote task.', 'error');
        return;
      }
      try {
        const result = await registry.forgetTask(backgroundTaskContext(ctx), id, { force: flag === '--force' });
        updateUi(ctx);
        ctx.ui.notify(`Forgot local monitoring for ${id}. ${result.execution?.kind === 'external' ? 'This does not stop the remote task.' : 'Terminal local task removed; no process was stopped.'} Historical logs are retained.${result.admissionForgotten ? ' Unconfirmed admission removed from memory only; no durable exclusion was written. Later discovery of a real remote record may restore monitoring.' : ''}`, 'info');
      } catch (error) {
        ctx.ui.notify(`Could not forget local monitoring: ${error instanceof Error ? error.message : String(error)}`, 'error');
      }
    },
  });

  pi.registerCommand('bg-clear', {
    description: 'Clear finished background task footer notices',
    handler: (_args, ctx) => {
      notifyClearFinishedNotices(ctx);
      return Promise.resolve();
    },
  });

  pi.registerCommand('bg-update', {
    description: 'Show how to update pi-background-tasks to the latest published version',
    handler: (_args, ctx) => {
      const current = PACKAGE_VERSION ?? 'unknown';
      const latest = latestKnownVersion;
      const pinnedNpm = latest ? `${PACKAGE_NAME}@${latest}` : `${PACKAGE_NAME}@<version>`;
      const lines = [
        latest
          ? `pi-background-tasks ${current} is installed; ${latest} is the latest published version.`
          : `pi-background-tasks ${current} is installed.`,
        'Update from npm:',
        `  pi install npm:${PACKAGE_NAME}@latest`,
        `  pi install npm:${pinnedNpm}`,
        'Git releases are independent of npm versions; use main only when you want current repository state:',
        `  pi install ${GIT_INSTALL_TARGET}@main`,
        `For a pinned git release, first verify the tag exists, then use ${GIT_INSTALL_TARGET}@<existing-tag>.`,
        'This command only prints update instructions; it does not install or self-update.',
      ];
      ctx.ui.notify(lines.join('\n'), 'info');
      return Promise.resolve();
    },
  });

  pi.registerShortcut('shift+down' satisfies KeyId, {
    description: 'Open focused background task footer dock',
    handler: async (ctx) => {
      await openTaskManager(ctx);
    },
  });

  pi.registerShortcut('ctrl+alt+c' satisfies KeyId, {
    description:
      'Clear finished background task footer notices (terminal-dependent fallback for /bg-clear)',
    handler: (ctx) => {
      notifyClearFinishedNotices(ctx);
    },
  });

  pi.registerCommand('jobs', {
    description: 'List running and recent tasks; retry retries remote restoration',
    handler: async (args, ctx) => {
      currentCtx = ctx;
      if (args.trim() === 'retry') await restoreRemote(ctx, true);
      ctx.ui.notify(
        formatSnapshotList(registry.allTasks().map((task) => registry.snapshot(task))),
        'info',
      );
      updateUi(ctx);
      return Promise.resolve();
    },
  });

  pi.registerCommand('logs', {
    description: 'Show bounded output from a background task: /logs <id> [maxBytes]',
    getArgumentCompletions: (prefix) => {
      const matches = registry
        .allTasks()
        .filter((task) => task.id.startsWith(prefix.trim()))
        .slice(0, 20)
        .map((task) => ({
          value: task.id,
          label: `${task.id} ${taskDisplayName(task)}`,
          description: `${task.status} — ${truncateChars(task.command, 60)}`,
        }));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      try {
        currentCtx = ctx;
        const [id, bytes] = args.trim().split(/\s+/, 2);
        const task = registry.resolveTask(id ?? '');
        const maxBytes = normalizeMaxBytes(Number(bytes), DEFAULT_LOG_BYTES);
        const logs = await registry.getTaskLogs(task, maxBytes, true);
        ctx.ui.notify(logs.text, 'info');
      } catch (error) {
        ctx.ui.notify(
          `Background logs error: ${error instanceof Error ? error.message : String(error)}`,
          'error',
        );
      }
    },
  });

  pi.registerCommand('kill', {
    description: 'Stop a running background task: /kill <id>',
    getArgumentCompletions: (prefix) => {
      const matches = registry
        .allTasks()
        .filter((task) => task.status === 'running' && task.id.startsWith(prefix.trim()))
        .slice(0, 20)
        .map((task) => ({
          value: task.id,
          label: `${task.id} ${taskDisplayName(task)}`,
          description: truncateChars(task.command, 70),
        }));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      try {
        currentCtx = ctx;
        const task = registry.resolveTask(args.trim());
        await registry.stopTask(task, 'user');
        ctx.ui.notify(
          `Killed ${taskDisplayName(task)} (${task.id}). Output: ${task.outputPath}`,
          'info',
        );
        updateUi(ctx);
      } catch (error) {
        ctx.ui.notify(
          `Background kill error: ${error instanceof Error ? error.message : String(error)}`,
          'error',
        );
      }
    },
  });

  pi.registerTool<typeof BgRunParams, BgRunDetails>({
    name: 'bg_run',
    label: 'Background Run',
    description: `Start a named long-running shell command or attach a read-only Slurm or resource_session task monitor in the background and return immediately with a task ID and output path. By default, completed, failed, or killed terminal state is delivered automatically as <background-task-notification> and starts a follow-up agent turn; do not sleep or poll merely to wait. Output is written to .pi/tasks and model-visible logs are bounded to ${formatSize(MAX_LOG_BYTES)}.`,
    promptSnippet:
      'Start a named long-running shell command; default terminal notification wakes a follow-up turn, so yield instead of polling',
    promptGuidelines: [
      'Use bg_run instead of bash for commands expected to run for a long time, such as test suites, dev servers, watchers, or builds.',
      'Always set isAgent: true only when the background task launches an LLM/agent process; set isAgent: false for scripts, tests, dev servers, sleeps, and ordinary shell commands.',
      'When using bg_run, always set name to a concise 2-6 word human-readable label for the footer task dock; do not use the raw command as the name unless it is already short and meaningful.',
      'bg_run returns immediately. With notifyOnCompletion:true and triggerOnCompletion:true (both defaults), completed, failed, or killed terminal state is delivered as <background-task-notification> and automatically starts a follow-up agent turn.',
      'After a default bg_run launch, continue only independent useful work that does not merely wait for the task; otherwise briefly acknowledge it if useful, then end the current turn. Do not call sleep, bg_status, or bg_logs merely to wait; the terminal notification will wake you.',
      'Treat <background-task-notification> as durable terminal truth. Do not call bg_status to reconfirm it; call bg_logs only when the task output is needed.',
      'Use bg_status/bg_logs only when the user explicitly requests an update, automatic notification or wake-up was deliberately disabled, there is concrete evidence the task is hung, or a terminal notification arrived and output details are needed.',
      'Do not set notifyOnCompletion:false or triggerOnCompletion:false unless intentionally opting out of automatic completion handling.',
    ],
    parameters: BgRunParams,
    prepareArguments(args): BgRunParamsValue {
      if (!args || typeof args !== 'object') throw new Error('bg_run arguments must be an object');
      const input = args as BgToolArgumentRecord;
      if ('kind' in args && args.kind !== undefined && args.kind !== 'shell' && args.kind !== 'slurm' && args.kind !== 'resource_session') throw new Error('Unsupported task kind');
      if ('kind' in args && (args.kind === 'slurm' || args.kind === 'resource_session')) return args as BgRunParamsValue;
      if ('attach' in args && args.attach !== undefined) throw new Error('attach requires kind:slurm or kind:resource_session');
      if (typeof input.command !== 'string') throw new Error('bg_run requires command string');
      if (typeof input.isAgent !== 'boolean') {
        throw new Error(
          'bg_run requires isAgent boolean. Set true only for LLM/agent tasks; set false for scripts, tests, servers, sleeps, and ordinary shell commands.',
        );
      }
      const prepared: BgRunParamsValue = {
        command: input.command,
        name:
          normalizeTaskName(input.name) ??
          normalizeTaskName(input.description) ??
          deriveTaskNameFromCommand(input.command),
        isAgent: input.isAgent,
      };
      if ('logs' in args && args.logs !== undefined) prepared.logs = args.logs as NonNullable<BgRunParamsValue['logs']>;
      if (typeof input.description === 'string') prepared.description = input.description;
      if (typeof input.timeoutSeconds === 'number') prepared.timeoutSeconds = input.timeoutSeconds;
      if (typeof input.notifyOnCompletion === 'boolean')
        prepared.notifyOnCompletion = input.notifyOnCompletion;
      if (typeof input.triggerOnCompletion === 'boolean')
        prepared.triggerOnCompletion = input.triggerOnCompletion;
      return prepared;
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const monitor = params.kind === 'slurm' || params.kind === 'resource_session';
      if (params.kind !== undefined && params.kind !== 'shell' && !monitor) throw new Error('Unsupported task kind');
      if (!monitor && params.attach !== undefined) throw new Error('attach requires kind:slurm or kind:resource_session');
      if (monitor) {
        if (!params.attach || params.command !== undefined || params.isAgent === true) throw new Error(`${params.kind} requires attach and forbids command/isAgent:true`);
        if (params.kind === 'resource_session') {
          if (params.attach.logDirectory === undefined || params.attach.taskNumber === undefined) throw new Error('resource_session requires attach.logDirectory and attach.taskNumber');
          validateMonitorAttach({...params.attach, kind: 'resource_session'});
        } else validateMonitorAttach(params.attach);
        if (params.keyPattern !== undefined) {
          if (params.keyPattern.length > 256 || /[()*+?{}]|\\[1-9]/.test(params.keyPattern)) throw new Error('Unsafe keyPattern: quantifiers, groups and backreferences are forbidden');
          new RegExp(params.keyPattern, 'i');
        }
      } else if (typeof params.command !== 'string') throw new Error('bg_run requires command string');
      if (!monitor && typeof params.isAgent !== 'boolean') {
        throw new Error(
          'bg_run requires isAgent boolean. Set true only for LLM/agent tasks; set false for scripts, tests, servers, sleeps, and ordinary shell commands.',
        );
      }
      const taskOptions: StartTaskOptions = {
        name: params.name,
        isAgent: params.isAgent ?? false,
        ...(monitor && params.attach ? {slurm: {...(params.kind === 'resource_session' ? {kind: 'resource_session' as const} : {}), ...params.attach, ...(params.logs ? {logs: params.logs} : {}), ...(params.keyPattern === undefined ? {} : {keyPattern: params.keyPattern})}, localSlurm: params.localSlurm} : {}),
        notifyOnCompletion: params.notifyOnCompletion ?? true,
        triggerOnCompletion: params.triggerOnCompletion ?? true,
      };
      if (!monitor && params.logs) {
        taskOptions.sources = [
          ...(params.logs.files ?? []).map((path, index) => ({id: `file-${index}`, label: path, kind: 'file' as const, location: 'local' as const, path})),
          ...(params.logs.extra ?? []).map((pattern, index) => ({id: `glob-${index}`, label: pattern, kind: 'file' as const, location: 'local' as const, path: '.', pattern})),
        ];
      }
      if (params.description !== undefined) taskOptions.description = params.description;
      if (params.timeoutSeconds !== undefined) taskOptions.timeoutSeconds = params.timeoutSeconds;
      if (params.kind === 'resource_session' && params.attach) taskOptions.name = params.name ?? `rs ${params.attach.jobId} task-${String(params.attach.taskNumber)}`;
      const attachCommand = params.kind === 'resource_session'
        ? `resource_session attach ${params.attach?.jobId ?? ''} task-${String(params.attach?.taskNumber ?? '')}`
        : `slurm attach ${params.attach?.jobId ?? ''}`;
      const task = await startTask(ctx, params.command ?? attachCommand, taskOptions);
      const completionDelivery = deriveCompletionDeliveryGuidance(
        task.notifyOnCompletion,
        task.triggerOnCompletion,
      );
      return {
        content: textContent(
          `Started background task ${taskDisplayName(task)} (${task.id})\nStatus: ${task.status}\nPID: ${String(task.pid ?? 'unknown')}\nOutput: ${task.outputPath}\n${completionDelivery.text}\n${logSourceGuide(task)}`,
        ),
        details: { task: registry.snapshot(task) },
      };
    },
    renderCall(args, theme) {
      return new Text(
        `${theme.fg('toolTitle', theme.bold('bg_run '))}${theme.fg('muted', truncateChars(taskDisplayName(args), COMMAND_PREVIEW_CHARS))}`,
        0,
        0,
      );
    },
    renderResult(result, _options, theme) {
      const { task } = result.details;
      return new Text(
        `${theme.fg('success', '✓ started')} ${theme.fg('accent', taskDisplayName(task))} ${theme.fg('dim', `(${task.id})`)}\n${theme.fg('dim', `Output: ${task.outputPath}`)}`,
        0,
        0,
      );
    },
  });

  pi.registerTool<typeof BgPiAttestedParams, BgRunDetails>({
    name: 'bg_run_pi_attested',
    label: 'Attested Pi Run',
    description:
      'Opt-in evidence-oriented direct Pi spawn. Launches exactly one `pi --mode json` child, records raw Pi events/stderr, hashes prompt/report/output, observes OAuth through ModelRegistry, and emits a strict attestation sidecar only after successful completion.',
    promptSnippet: 'Start an attested direct Pi agent task and return its task ID plus output path',
    promptGuidelines: [
      'Use only when the user explicitly asks for an attested Pi evidence-producing task; ordinary background work should use bg_run unchanged.',
      'Provide provider/model as structured fields and a relative reportPath that the child Pi prompt will write before exit.',
      'Do not provide channel, auth, route, or hash claims; the producer observes those facts itself and fails loudly if it cannot attest them.',
    ],
    parameters: BgPiAttestedParams,
    prepareArguments(args): BgPiAttestedParamsValue {
      if (!args || typeof args !== 'object')
        throw new Error('bg_run_pi_attested arguments must be an object');
      const input = args as BgPiAttestedArgumentRecord;
      if (typeof input.name !== 'string') throw new Error('bg_run_pi_attested requires name');
      if (typeof input.provider !== 'string')
        throw new Error('bg_run_pi_attested requires provider');
      if (typeof input.model !== 'string') throw new Error('bg_run_pi_attested requires model');
      if (typeof input.prompt !== 'string') throw new Error('bg_run_pi_attested requires prompt');
      if (typeof input.reportPath !== 'string')
        throw new Error('bg_run_pi_attested requires reportPath');
      const prepared: BgPiAttestedParamsValue = {
        name: input.name,
        provider: input.provider,
        model: input.model,
        prompt: input.prompt,
        reportPath: input.reportPath,
      };
      if (Array.isArray(input.extraPiArgs)) {
        if (!input.extraPiArgs.every((entry) => typeof entry === 'string'))
          throw new Error('bg_run_pi_attested extraPiArgs entries must be strings');
        prepared.extraPiArgs = input.extraPiArgs;
      }
      if (typeof input.thinking === 'string') prepared.thinking = input.thinking;
      if (typeof input.timeoutSeconds === 'number') prepared.timeoutSeconds = input.timeoutSeconds;
      return prepared;
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const task = await startAttestedPiTask(ctx, params);
      return {
        content: textContent(
          `Started attested Pi task ${taskDisplayName(task)} (${task.id})\nStatus: ${task.status}\nPID: ${String(task.pid ?? 'unknown')}\nOutput: ${task.outputPath}\nAttestation: ${task.attestationPath ?? 'pending until completion'}`,
        ),
        details: { task: registry.snapshot(task) },
      };
    },
    renderCall(args, theme) {
      return new Text(
        `${theme.fg('toolTitle', theme.bold('bg_run_pi_attested '))}${theme.fg('muted', truncateChars(args.name, COMMAND_PREVIEW_CHARS))}`,
        0,
        0,
      );
    },
    renderResult(result, _options, theme) {
      const { task } = result.details;
      return new Text(
        `${theme.fg('success', '✓ started')} ${theme.fg('accent', taskDisplayName(task))} ${theme.fg('dim', `(${task.id})`)}\n${theme.fg('dim', `Output: ${task.outputPath}`)}\n${theme.fg('dim', `Attestation: ${task.attestationPath ?? 'pending'}`)}`,
        0,
        0,
      );
    },
  });

  pi.registerTool<typeof BgStatusParams, BgStatusDetails>({
    name: 'bg_status',
    label: 'Background Status',
    description:
      'Inspect one background task or list all running/recent background tasks. This is a point-in-time inspection tool, not a waiting primitive.',
    promptSnippet:
      'Inspect point-in-time status for one or all background tasks; never poll it as a wait loop',
    promptGuidelines: [
      'Use bg_status for deliberate point-in-time inspection, not as a waiting primitive.',
      'A running result is not an instruction to poll again. Do not repeatedly call bg_status while an automatic terminal notification is pending.',
      'Use bg_status when the user explicitly requests an update, automatic completion handling was disabled, or concrete evidence suggests a task is hung; terminal notifications do not need reconfirmation.',
    ],
    parameters: BgStatusParams,
    execute(_toolCallId, params) {
      const selected = params.taskId ? [registry.resolveTask(params.taskId)] : registry.allTasks();
      const snapshots = selected.map((task) => registry.snapshot(task));
      return Promise.resolve({
        content: textContent(`${formatSnapshotList(snapshots)}\n${snapshots.slice(0, 20).map(logSourceGuide).join('\n\n')}`),
        details: { tasks: snapshots },
      });
    },
    renderCall(args, theme) {
      return new Text(
        `${theme.fg('toolTitle', theme.bold('bg_status'))}${args.taskId ? ` ${theme.fg('accent', args.taskId)}` : ''}`,
        0,
        0,
      );
    },
    renderResult: renderPlainResult,
  });

  pi.registerTool<typeof BgLogsParams, BgLogsDetails | {scheduleId:string; events:true}>({
    name: 'bg_logs',
    label: 'Background Logs',
    description: `Read bounded output from a background task for deliberate inspection; this is not a waiting primitive. Output is capped at ${formatSize(MAX_LOG_BYTES)} for model safety and points to the full output file when truncated.`,
    promptSnippet: 'Read bounded task output when needed; never tail it repeatedly as a wait loop',
    promptGuidelines: [
      'Use bg_logs with a modest maxBytes value only when task output is needed, without flooding context.',
      'Do not repeatedly call bg_logs to wait for completion while an automatic terminal notification is pending.',
      'Use bg_status first only when a deliberate inspection requires the current task state; do not reconfirm a terminal notification.',
    ],
    parameters: BgLogsParams,
    async execute(_toolCallId, params, _signal, _update, ctx) {
      let taskId = params.taskId;
      if (params.scheduleId) {
        const record = await registry.schedule(backgroundTaskContext(ctx),{action:'get',scheduleId:params.scheduleId});
        if (!('runs' in record)) throw new Error('Invalid schedule response');
        if (params.source === 'events') {
          const text = JSON.stringify(record.events,null,2);
          const max = normalizeMaxBytes(params.maxBytes);
          const data = Buffer.from(text);
          return {content:textContent(data.subarray(Math.max(0,data.length-max)).toString()), details:{scheduleId:params.scheduleId, events:true as const}};
        }
        taskId = taskId ?? record.runs.at(-1)?.id;
        await registry.restoreDurableTasks(backgroundTaskContext(ctx));
        await registry.restoreRemoteTasks(backgroundTaskContext(ctx));
      }
      const task = registry.resolveTask(taskId ?? '');
      const effectiveSource = params.source === undefined
        ? task.sources?.find(source => source.kind === 'digest')
        : task.sources?.find(source => source.id === params.source);
      let logs: Awaited<ReturnType<BackgroundTaskRegistry['getTaskLogs']>>;
      try {
        logs = await registry.getTaskLogs(task, normalizeMaxBytes(params.maxBytes), params.tail ?? true, params.source);
      } catch (error) {
        if (error instanceof Error && /\bUnregistered log source\b/.test(error.message)) {
          throw new Error(`Unregistered log source. Use a registered source ID, not a path.\n${logSourceGuide(task)}`);
        }
        throw error;
      }
      // Registry notices are metadata, not digest records. Preserve their bytes.
      const output = effectiveSource?.kind === 'digest'
        ? logs.text.split(/(\n\n\[(?:Full output:|Showing |background task error:|background task timeout:)[^\n]*\](?:\n\n)?)/g)
          .map((part, index) => index % 2 ? part : formatDigestForDisplay(part)).join('')
        : logs.text;
      return {
        content: textContent(`${output}\n\n${logSourceGuide(task)}`),
        details: logs.details,
      };
    },
    renderCall(args, theme) {
      return new Text(
        `${theme.fg('toolTitle', theme.bold('bg_logs '))}${theme.fg('accent', args.taskId ?? args.scheduleId ?? '')}`,
        0,
        0,
      );
    },
    renderResult(result, { expanded }, theme) {
      const details = result.details;
      if ('events' in details) return new Text(`Schedule events: ${details.scheduleId}\n${result.content.map(item => item.type === 'text' ? item.text : '').join('\n')}`,0,0);
      let text = `${theme.fg('accent', taskDisplayName(details.task))} ${theme.fg('dim', `(${details.task.id})`)} ${theme.fg('muted', details.tail ? 'tail' : 'head')} ${formatSize(details.bytesRead)}`;
      if (details.truncated) text += theme.fg('warning', ' (truncated)');
      text += `\n${theme.fg('dim', `Full output: ${details.path}`)}`;
      if (expanded) {
        const output = result.content
          .map((content) => (content.type === 'text' ? content.text : '[image content]'))
          .join('\n');
        text += `\n${theme.fg('toolOutput', output.split('\n').slice(0, 30).join('\n'))}`;
      }
      return new Text(text, 0, 0);
    },
  });

  pi.registerTool<typeof BgKillParams, BgKillDetails>({
    name: 'bg_kill',
    label: 'Background Kill',
    description:
      'Stop a running background task by ID. Fails loudly if the task is unknown or already finished.',
    promptSnippet: 'Stop a running background task by ID',
    promptGuidelines: [
      'Use bg_kill when the user asks to stop a background task or when a bg_run command is no longer needed.',
    ],
    parameters: BgKillParams,
    async execute(_toolCallId, params) {
      const task = registry.resolveTask(params.taskId);
      await registry.stopTask(task, 'user');
      const message = task.slurm?.kind === 'resource_session'
        ? `Stopped monitoring resource_session job ${task.slurm.jobId} task-${String(task.slurm.taskNumber)}. Neither the allocation nor the task was stopped. Output: ${task.outputPath}`
        : task.slurm ? `Stopped monitoring Slurm job ${task.slurm.jobId}. The job was not cancelled. Output: ${task.outputPath}` : `Killed background task ${taskDisplayName(task)} (${task.id}). Output: ${task.outputPath}`;
      return {
        content: textContent(message),
        details: { task: registry.snapshot(task), message },
      };
    },
    renderCall(args, theme) {
      return new Text(
        `${theme.fg('toolTitle', theme.bold('bg_kill '))}${theme.fg('accent', args.taskId)}`,
        0,
        0,
      );
    },
    renderResult(result, _options, theme) {
      const { task } = result.details;
      return new Text(
        `${theme.fg('warning', '■ killed')} ${theme.fg('accent', taskDisplayName(task))} ${theme.fg('dim', `(${task.id})`)}\n${theme.fg('dim', `Output: ${task.outputPath}`)}`,
        0,
        0,
      );
    },
  });
}
