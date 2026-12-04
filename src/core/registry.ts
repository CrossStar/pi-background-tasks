import { createOutputCapture } from '../persistent/shared.mjs';
import { monitorExclusion } from './monitor-exclusion.ts';
import { dirname } from 'node:path';
import { captureRemote } from './remote-persistent.ts';
import * as durable from '../persistent/client.ts';
import type { BackgroundExecutionProvider, BackgroundExecutionResolver } from './execution-backend.ts';
import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { join, normalize, resolve } from 'node:path';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { formatSize } from '@earendil-works/pi-coding-agent';
import {
  boundedRead,
  deriveTaskNameFromCommand,
  escapeXml,
  formatAgentActivityLine,
  formatDuration,
  isJsonObject,
  normalizeTaskName,
  parseAgentActivity,
  parseJsonText,
  sanitizePathSegment,
  shellInvocation,
  shellQuote,
  snapshot,
  taskDisplayName,
  type BgLogsDetails,
  type BgTask,
  type BgTaskSnapshot,
  type JsonObject,
  type KillKind,
  type StartAttestedPiTaskOptions,
  type StartManagedTaskOptions,
  type StartTaskOptions,
  type TaskContextUsage,
  type TaskStatus,
  type TaskTokenUsage,
  type TaskToolUsage,
  validateMonitorAttach,
} from './common.ts';
import {
  ATTESTED_TASK_ID_PATTERN,
  attestedPiChildEnv,
  buildAttestedPiArgv,
  buildPiTaskAttestation,
  closeAndFsyncOutputStream,
  gitAuthoritySnapshot,
  gitRepoRoot,
  makeAttestedTaskId,
  makeAttestedTaskPaths,
  observePiOAuth,
  parsePiJsonEvents,
  resolveReportPath,
  spawnAndCapturePi,
  writeFileFsynced,
  writeJsonAtomic,
} from './attested-pi-run.ts';
import {
  assertWindowsCommandLineWithinLimit,
  resolvePiLaunch,
  type PiLaunchSpec,
} from './pi-launch.ts';
import { resolveAnthropicAttributionExtensionPath } from './anthropic-attribution-path.ts';
import {
  runWindowsTaskkill,
  type TaskkillOutcome,
  type WindowsKillPhase,
  type WindowsTaskkillOptions,
} from './windows-taskkill.ts';

export const MAX_OUTPUT_BYTES = Number(process.env['PI_BG_MAX_OUTPUT_BYTES'] ?? 20 * 1024 * 1024);
export const KILL_GRACE_MS = 3000;
export const STOP_WAIT_MS = KILL_GRACE_MS + 1500;
export const MAX_RECENT_TASKS = 100;
const TELEMETRY_BUFFER_CHARS = 512 * 1024;
export const WIN32_CMD_PI_TELEMETRY_UNAVAILABLE_REASON =
  'win32-cmd-cannot-safely-intercept-pi-argv';

export interface BackgroundTaskModelRegistry
  extends Pick<ExtensionContext['modelRegistry'], 'getAll'> {
  find?: (provider: string, modelId: string) => Model<Api> | undefined;
  isUsingOAuth?: (model: Model<Api>) => boolean;
}

export interface BackgroundTaskContext {
  cwd: string;
  sessionId?: string;
  modelRegistry: BackgroundTaskModelRegistry;
  model?: ExtensionContext['model'] | undefined;
}

interface OutputEventSource {
  on(event: 'data', listener: (data: Buffer | string) => void): unknown;
}

interface ChildStdin {
  write(data: Buffer, callback: (error?: Error | null) => void): boolean;
  end(callback?: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
}

export interface BackgroundTaskChildProcess {
  dispose?: () => void | Promise<void>;
  pid?: number | undefined;
  stdin?: ChildStdin | null | undefined;
  stdout?: OutputEventSource | null | undefined;
  stderr?: OutputEventSource | null | undefined;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
}

export type BackgroundTaskSpawn = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => BackgroundTaskChildProcess;

type KillProcessFn = (pid: number, signal?: NodeJS.Signals | number) => boolean;
type KillTreeFn = (
  pid: number,
  phase: WindowsKillPhase,
  signal?: AbortSignal,
) => Promise<TaskkillOutcome>;

interface WindowsKillState {
  softController?: AbortController | undefined;
  softPromise?: Promise<void> | undefined;
  forcePromise?: Promise<void> | undefined;
  forceFailure?: Error | undefined;
  forceFailureListeners?: Array<(error: Error) => void> | undefined;
}

export interface CompletionNotificationMessage {
  customType: 'background-task-notification';
  content: string;
  display: true;
  details: BgTaskSnapshot;
}

export interface CompletionNotificationOptions {
  deliverAs: 'followUp';
  triggerTurn: boolean;
}

export type CompletionNotificationSender = (
  message: CompletionNotificationMessage,
  options: CompletionNotificationOptions,
) => void;

export type CompletionDeliveryState = 'delivered' | 'pending' | 'ready';
export type CompletionDeliveryChecker = (task: BgTaskSnapshot) => CompletionDeliveryState;

export interface BackgroundTaskHostBindings {
  resolveExecution?: BackgroundExecutionResolver | undefined;
  onChange?: () => void;
  sendCompletionNotification: CompletionNotificationSender;
  getCompletionDeliveryState?: CompletionDeliveryChecker;
  publishTerminal?: (task: BgTaskSnapshot) => void;
}

export interface BackgroundTaskRegistryOptions {
  resolveExecution?: BackgroundExecutionResolver | undefined;
  onChange?: () => void;
  sendCompletionNotification: CompletionNotificationSender;
  getCompletionDeliveryState?: CompletionDeliveryChecker;
  publishTerminal?: (task: BgTaskSnapshot) => void;
  spawn?: BackgroundTaskSpawn;
  killProcess?: KillProcessFn;
  killTree?: KillTreeFn;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  makeTaskId?: () => string;
  now?: () => number;
  maxOutputBytes?: number;
  maxRecentTasks?: number;
  killGraceMs?: number;
  stopWaitMs?: number;
  logger?: Pick<Console, 'error'>;
}

interface RuntimeDir {
  abs: string;
  display: string;
}

interface ModelWindowIndex {
  byQualifiedId: Record<string, number>;
  byId: Record<string, number>;
  defaultModel?: string | undefined;
  defaultProvider?: string | undefined;
  defaultContextWindow?: number | undefined;
}

function defaultTaskId(): string {
  return `b${randomBytes(4).toString('hex')}`;
}

function dirNameFromDisplay(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts.length >= 2 ? (parts.at(-2) ?? '') : '';
}

export function commandMayLaunchPiAgent(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env['PI_BG_DISABLE_PI_TELEMETRY'] === '1') return false;
  return /(^|[\s;&|()])pi(?=\s)(?=[^\n;&|]*(?:\s-p(?:\s|$)|\s--print(?:\s|$)|\s--mode(?:=|\s+)json\b))/m.test(
    command,
  );
}

export function buildModelWindowIndex(
  ctx: Pick<BackgroundTaskContext, 'modelRegistry' | 'model'>,
): ModelWindowIndex {
  const byQualifiedId: Record<string, number> = {};
  const candidatesById = new Map<string, Set<number>>();
  for (const model of ctx.modelRegistry.getAll()) {
    const contextWindow =
      typeof model.contextWindow === 'number' &&
      Number.isFinite(model.contextWindow) &&
      model.contextWindow > 0
        ? Math.floor(model.contextWindow)
        : undefined;
    if (!contextWindow) continue;
    byQualifiedId[`${model.provider}/${model.id}`] = contextWindow;
    let candidates = candidatesById.get(model.id);
    if (!candidates) {
      candidates = new Set<number>();
      candidatesById.set(model.id, candidates);
    }
    candidates.add(contextWindow);
  }
  const byId: Record<string, number> = {};
  for (const [id, windows] of candidatesById) {
    const onlyWindow = windows.values().next();
    if (windows.size === 1 && !onlyWindow.done) byId[id] = onlyWindow.value;
  }
  const current = ctx.model;
  return {
    byQualifiedId,
    byId,
    defaultModel: current?.id,
    defaultProvider: current?.provider,
    defaultContextWindow: current?.contextWindow,
  };
}

export function createPiTelemetryWrapperSource(
  index: ModelWindowIndex,
  launch: PiLaunchSpec = resolvePiLaunch(),
): string {
  return `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const index = ${JSON.stringify(index)};
const launch = ${JSON.stringify(launch)};
const WINDOWS_COMMAND_LINE_LIMIT = 32767;

const tokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
let costTotal = 0;
let hasCostTotal = false;
let agentModel;
const toolUsage = { total: 0, failed: 0, byName: {} };
const seenToolCallIds = new Set();
const failedToolCallIds = new Set();

function nonNegativeInteger(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function normalizeUsage(usage) {
  if (!usage) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  const input = nonNegativeInteger(usage.input);
  const output = nonNegativeInteger(usage.output);
  const cacheRead = nonNegativeInteger(usage.cacheRead);
  const cacheWrite = nonNegativeInteger(usage.cacheWrite);
  const explicitTotal = nonNegativeInteger(usage.totalTokens);
  const totalTokens = explicitTotal || (input + output + cacheRead + cacheWrite);
  const cost = usage.cost && typeof usage.cost.total === "number" && Number.isFinite(usage.cost.total) && usage.cost.total >= 0
    ? usage.cost.total
    : undefined;
  return { input, output, cacheRead, cacheWrite, totalTokens, cost };
}

function addTokenUsage(usage) {
  const normalized = normalizeUsage(usage);
  if (!normalized.totalTokens) return normalized;
  tokenUsage.input += normalized.input;
  tokenUsage.output += normalized.output;
  tokenUsage.cacheRead += normalized.cacheRead;
  tokenUsage.cacheWrite += normalized.cacheWrite;
  tokenUsage.totalTokens += normalized.totalTokens;
  if (normalized.cost !== undefined) {
    costTotal += normalized.cost;
    hasCostTotal = true;
  }
  return normalized;
}

function currentTokenUsage() {
  if (!tokenUsage.totalTokens) return undefined;
  const out = { ...tokenUsage };
  if (hasCostTotal) out.costTotal = costTotal;
  return out;
}

function markToolStarted(id, name) {
  const key = id ? String(id) : undefined;
  if (key && seenToolCallIds.has(key)) return;
  if (key) seenToolCallIds.add(key);
  const toolName = name ? String(name) : "unknown";
  toolUsage.total += 1;
  toolUsage.byName[toolName] = (toolUsage.byName[toolName] || 0) + 1;
}

function markToolFailed(id) {
  const key = id ? String(id) : undefined;
  if (key && failedToolCallIds.has(key)) return;
  if (key) failedToolCallIds.add(key);
  toolUsage.failed += 1;
}

function currentToolUsage() {
  if (!toolUsage.total && !toolUsage.failed) return undefined;
  return { total: toolUsage.total, failed: toolUsage.failed, byName: { ...toolUsage.byName } };
}

function renderWindowsArgument(value) {
  if (value.length > 0 && !/[ \\t\"]/.test(value)) return value;
  let rendered = "\\\"";
  let backslashes = 0;
  for (const char of value) {
    if (char === "\\\\") {
      backslashes += 1;
      continue;
    }
    if (char === "\\\"") {
      rendered += "\\\\".repeat(backslashes * 2 + 1);
      rendered += "\\\"";
      backslashes = 0;
      continue;
    }
    if (backslashes > 0) {
      rendered += "\\\\".repeat(backslashes);
      backslashes = 0;
    }
    rendered += char;
  }
  if (backslashes > 0) rendered += "\\\\".repeat(backslashes * 2);
  rendered += "\\\"";
  return rendered;
}

function assertWindowsLimit(stage, args) {
  if (process.platform !== "win32") return;
  const measured = [launch.executable, ...launch.argvPrefix, ...args].map(renderWindowsArgument).join(" ").length + 1;
  if (measured > WINDOWS_COMMAND_LINE_LIMIT) {
    const error = new Error("pi_command_line_too_long: " + stage + " measured UTF-16 command line length " + String(measured) + " exceeds limit " + String(WINDOWS_COMMAND_LINE_LIMIT));
    error.code = "pi_command_line_too_long";
    throw error;
  }
}

function emitUnifiedTelemetry(payload) {
  const out = { type: "background-task-telemetry", ...payload };
  const tokens = currentTokenUsage();
  const tools = currentToolUsage();
  if (tokens && !out.tokenUsage) out.tokenUsage = tokens;
  if (tools && !out.toolUsage) out.toolUsage = tools;
  if (agentModel && !out.model) out.model = agentModel;
  process.stdout.write(JSON.stringify(out) + "\\n");
}

function emitActivity(activity) {
  process.stdout.write(JSON.stringify({ type: "background-task-activity", ...activity }) + "\\n");
}

function summarizeArgs(args) {
  if (!args || typeof args !== "object") return "";
  const pick = (value) => {
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 200);
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return undefined;
  };
  const preferred = ["path", "file_path", "file", "filename", "command", "cmd", "pattern", "query", "url", "name", "value", "text", "message"];
  for (const key of preferred) { const summary = pick(args[key]); if (summary) return summary; }
  for (const key of Object.keys(args)) { const summary = pick(args[key]); if (summary) return summary; }
  return "";
}

function emitAssistantActivity(message) {
  const content = message && Array.isArray(message.content) ? message.content : [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      emitActivity({ kind: "assistant_text", text: part.text });
    } else if (part.type === "thinking" || part.type === "reasoning") {
      const text = typeof part.text === "string" ? part.text : (typeof part.thinking === "string" ? part.thinking : "");
      if (text.trim()) emitActivity({ kind: "reasoning", text: text });
    }
  }
}

function resolveModelName(fromMessage, fromArgs, providerFromArgs) {
  const message = fromMessage ? String(fromMessage) : "";
  const args = fromArgs ? String(fromArgs) : "";
  const bareOf = (value) => value.includes("/") ? value.split("/").pop() : value;
  if (message && message.includes("/")) return message;
  if (args && args.includes("/") && (!message || bareOf(args) === message)) return args;
  const primary = message || args;
  if (!primary) return undefined;
  if (primary.includes("/")) return primary;
  if (providerFromArgs) return providerFromArgs + "/" + primary;
  if (index.defaultProvider) return index.defaultProvider + "/" + primary;
  return primary;
}

function parseInvocation(argv) {
  const out = [];
  let model;
  let provider;
  let hasMode = false;
  let modeValue;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-p" || arg === "--print") continue;
    if (arg === "--mode") {
      hasMode = true;
      modeValue = argv[i + 1];
      out.push(arg);
      if (i + 1 < argv.length) out.push(argv[++i]);
      continue;
    }
    if (arg.startsWith("--mode=")) {
      hasMode = true;
      modeValue = arg.slice("--mode=".length);
      out.push(arg);
      continue;
    }
    if (arg === "--model" && i + 1 < argv.length) {
      model = argv[i + 1];
      out.push(arg, argv[++i]);
      continue;
    }
    if (arg.startsWith("--model=")) model = arg.slice("--model=".length);
    if (arg === "--provider" && i + 1 < argv.length) {
      provider = argv[i + 1];
      out.push(arg, argv[++i]);
      continue;
    }
    if (arg.startsWith("--provider=")) provider = arg.slice("--provider=".length);
    out.push(arg);
  }
  if (hasMode && modeValue !== "json") return { args: argv, parseJson: false, model, provider };
  if (!hasMode) out.unshift("--mode", "json");
  return { args: out, parseJson: true, model, provider };
}

function resolveWindow(modelFromArgs, providerFromArgs, modelFromMessage) {
  const candidates = [];
  if (modelFromMessage) candidates.push(modelFromMessage);
  if (modelFromArgs) candidates.push(modelFromArgs);
  if (modelFromArgs && providerFromArgs && !modelFromArgs.includes("/")) candidates.push(providerFromArgs + "/" + modelFromArgs);
  if (modelFromArgs && index.defaultProvider && !modelFromArgs.includes("/")) candidates.push(index.defaultProvider + "/" + modelFromArgs);
  if (index.defaultModel && index.defaultProvider) candidates.push(index.defaultProvider + "/" + index.defaultModel);
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (index.byQualifiedId[candidate]) return index.byQualifiedId[candidate];
    const bare = String(candidate).includes("/") ? String(candidate).split("/").pop() : String(candidate);
    if (bare && index.byId[bare]) return index.byId[bare];
  }
  return index.defaultContextWindow || 0;
}

function countToolCallsFromMessage(message) {
  const content = message && Array.isArray(message.content) ? message.content : [];
  for (const part of content) {
    if (part && part.type === "toolCall") markToolStarted(part.id, part.name);
  }
}

function emitMessageTelemetry(message, modelFromArgs, providerFromArgs) {
  const usage = addTokenUsage(message && message.usage);
  const resolvedModel = resolveModelName(message && message.model, modelFromArgs, providerFromArgs);
  if (resolvedModel) agentModel = resolvedModel;
  const contextWindow = resolveWindow(modelFromArgs, providerFromArgs, message && message.model);
  const contextUsage = usage.totalTokens && contextWindow
    ? { tokens: usage.totalTokens, contextWindow, percent: (usage.totalTokens / contextWindow) * 100 }
    : undefined;
  if (contextUsage) process.stdout.write(JSON.stringify({ type: "background-task-context-usage", ...contextUsage }) + "\\n");
  const payload = {};
  if (contextUsage) payload.contextUsage = contextUsage;
  emitUnifiedTelemetry(payload);
}

function emitToolTelemetry() {
  emitUnifiedTelemetry({});
}

const parsed = parseInvocation(process.argv.slice(2));
let child;
let buffer = "";
try {
  const childArgs = [...launch.argvPrefix, ...parsed.args];
  assertWindowsLimit("telemetry-wrapper-pi", parsed.args);
  child = spawn(launch.executable, childArgs, { stdio: ["ignore", "pipe", "pipe"], env: process.env, shell: false, windowsHide: true });
} catch (error) {
  const message = error && typeof error.message === "string" ? error.message : String(error);
  process.stderr.write("[pi-bg telemetry wrapper error: " + message + "]\\n");
  process.exitCode = 1;
}

if (child) {
  if (!parsed.parseJson) {
    child.stdout.pipe(process.stdout);
  } else {
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\\n");
      buffer = lines.pop() || "";
      for (const line of lines) processLine(line);
    });
  }
  child.stderr.on("data", (chunk) => process.stderr.write(chunk));
  child.on("error", (error) => {
    process.stderr.write("[pi-bg telemetry wrapper error: " + error.message + "]\\n");
  });
  child.on("close", (code, signal) => {
    if (parsed.parseJson && buffer.trim()) processLine(buffer);
    // Never call process.exit() here: the final message telemetry may still be
    // buffered on wrapper stdout, and forced exit can publish a stale context
    // snapshot from the preceding assistant turn. exitCode lets Node drain the
    // pipe; signal termination is deferred through the same stdout barrier.
    process.stdout.write("", () => {
      if (signal) process.kill(process.pid, signal);
      else process.exitCode = code ?? 0;
    });
  });
}

function processLine(line) {
  if (!line.trim()) return;
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    process.stdout.write(line + "\\n");
    return;
  }
  if (event.type === "tool_execution_start") {
    const toolName = event.toolName || event.tool_name || "tool";
    markToolStarted(event.toolCallId || event.tool_call_id, toolName);
    emitActivity({ kind: "tool_start", tool: String(toolName), argsSummary: summarizeArgs(event.args || event.arguments || event.input || event.parameters) });
    emitToolTelemetry();
    return;
  }
  if (event.type === "tool_execution_end") {
    const toolName = event.toolName || event.tool_name || "tool";
    if (event.isError) markToolFailed(event.toolCallId || event.tool_call_id);
    emitActivity({ kind: "tool_end", tool: String(toolName), isError: !!event.isError, error: typeof event.error === "string" ? event.error : undefined });
    emitToolTelemetry();
    return;
  }
  if (event.type === "message_end" && event.message && event.message.role === "assistant") {
    emitAssistantActivity(event.message);
    countToolCallsFromMessage(event.message);
    emitMessageTelemetry(event.message, parsed.model, parsed.provider);
  }
}
`;
}

interface ContextUsagePayload extends JsonObject {
  readonly contextWindow?: unknown;
  readonly tokens?: unknown;
  readonly percent?: unknown;
}

interface TokenUsagePayload extends JsonObject {
  readonly input?: unknown;
  readonly output?: unknown;
  readonly cacheRead?: unknown;
  readonly cacheWrite?: unknown;
  readonly totalTokens?: unknown;
  readonly costTotal?: unknown;
}

interface ToolUsagePayload extends JsonObject {
  readonly byName?: unknown;
  readonly failed?: unknown;
  readonly total?: unknown;
}

function normalizeContextUsage(value: unknown): TaskContextUsage | undefined {
  if (!isJsonObject(value)) return undefined;
  const input: ContextUsagePayload = value;
  const rawContextWindow = input.contextWindow;
  const contextWindow =
    typeof rawContextWindow === 'number' &&
    Number.isFinite(rawContextWindow) &&
    rawContextWindow > 0
      ? Math.floor(rawContextWindow)
      : undefined;
  if (!contextWindow) return undefined;
  const rawTokens = input.tokens;
  const tokens =
    rawTokens === null
      ? null
      : typeof rawTokens === 'number' && Number.isFinite(rawTokens) && rawTokens >= 0
        ? Math.floor(rawTokens)
        : null;
  const rawPercent = input.percent;
  const percent =
    rawPercent === null
      ? null
      : typeof rawPercent === 'number' && Number.isFinite(rawPercent) && rawPercent >= 0
        ? rawPercent
        : tokens === null
          ? null
          : (tokens / contextWindow) * 100;
  return { tokens, contextWindow, percent };
}

function parseContextUsageXml(xml: string): TaskContextUsage | undefined {
  const readNumber = (tag: string): number | null | undefined => {
    const match = new RegExp(`<${tag}>(.*?)</${tag}>`, 'i').exec(xml);
    if (!match) return undefined;
    const raw = match[1]?.trim();
    if (raw === 'null' || raw === '?') return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const tokens = readNumber('tokens');
  const contextWindow = readNumber('context-window') ?? readNumber('contextWindow');
  const percent = readNumber('percent');
  return normalizeContextUsage({ tokens, contextWindow, percent });
}

function nonNegativeInteger(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function normalizeModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 120 ? trimmed.slice(0, 120) : trimmed;
}

function normalizeTokenUsage(value: unknown): TaskTokenUsage | undefined {
  if (!isJsonObject(value)) return undefined;
  const input: TokenUsagePayload = value;
  const usage: TaskTokenUsage = {
    input: nonNegativeInteger(input.input),
    output: nonNegativeInteger(input.output),
    cacheRead: nonNegativeInteger(input.cacheRead),
    cacheWrite: nonNegativeInteger(input.cacheWrite),
    totalTokens: nonNegativeInteger(input.totalTokens),
  };
  if (usage.totalTokens <= 0)
    usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  const rawCostTotal = input.costTotal;
  if (typeof rawCostTotal === 'number' && Number.isFinite(rawCostTotal) && rawCostTotal >= 0)
    usage.costTotal = rawCostTotal;
  return usage.totalTokens > 0 ? usage : undefined;
}

function normalizeToolUsage(value: unknown): TaskToolUsage | undefined {
  if (!isJsonObject(value)) return undefined;
  const input: ToolUsagePayload = value;
  const byName: Record<string, number> = {};
  const rawByName = input.byName;
  if (isJsonObject(rawByName)) {
    for (const [name, count] of Object.entries(rawByName)) {
      const normalized = nonNegativeInteger(count);
      if (normalized > 0) byName[name] = normalized;
    }
  }
  const byNameTotal = Object.values(byName).reduce((sum, count) => sum + count, 0);
  const failed = nonNegativeInteger(input.failed);
  const total = Math.max(nonNegativeInteger(input.total), byNameTotal, failed);
  return total > 0 || failed > 0 ? { total, failed, byName } : undefined;
}

interface TelemetryControlPayload extends JsonObject {
  readonly type?: unknown;
  readonly contextUsage?: unknown;
  readonly tokenUsage?: unknown;
  readonly toolUsage?: unknown;
  readonly model?: unknown;
}

interface TelemetryDelta {
  context?: TaskContextUsage | undefined;
  tokens?: TaskTokenUsage | undefined;
  tools?: TaskToolUsage | undefined;
  model?: string | undefined;
}

function noopOnChange(): void {
  return undefined;
}

interface ProcessRegistryStore {
  readonly registries: Map<string, BackgroundTaskRegistry>;
}

const PROCESS_REGISTRY_STORE = Symbol.for('pi-background-tasks.process-registry.v2');

function processRegistryStore(): ProcessRegistryStore {
  const root = process as NodeJS.Process & {
    [PROCESS_REGISTRY_STORE]?: ProcessRegistryStore;
  };
  root[PROCESS_REGISTRY_STORE] ??= { registries: new Map() };
  return root[PROCESS_REGISTRY_STORE];
}

function processRegistryKey(ctx: Pick<BackgroundTaskContext, 'cwd' | 'sessionId'>): string {
  return JSON.stringify([
    resolve(ctx.cwd),
    ctx.sessionId ?? `session-${String(process.pid)}`,
    process.pid,
  ]);
}

export function acquireProcessRegistry(
  ctx: Pick<BackgroundTaskContext, 'cwd' | 'sessionId'>,
  candidate: BackgroundTaskRegistry,
): BackgroundTaskRegistry {
  candidate.bindSession(ctx);
  if (!ctx.sessionId?.trim()) return candidate;
  const store = processRegistryStore();
  const key = processRegistryKey(ctx);
  const existing = store.registries.get(key);
  if (existing !== undefined) {
    // This upgrade adds methods only: all retained instance fields have the same
    // layout. Detach first so callbacks captured by the previous implementation
    // fail their generation checks before the new host is bound.
    existing.detachHost();
    Object.setPrototypeOf(existing, BackgroundTaskRegistry.prototype);
    existing.upgradeRemoteMonitors();
    existing.bindSession(ctx);
    return existing;
  }
  store.registries.set(key, candidate);
  return candidate;
}

export function releaseProcessRegistry(
  ctx: Pick<BackgroundTaskContext, 'cwd' | 'sessionId'>,
  registry: BackgroundTaskRegistry,
): void {
  const store = processRegistryStore();
  const key = processRegistryKey(ctx);
  if (store.registries.get(key) === registry) store.registries.delete(key);
}

const MONITOR_STATE = Symbol.for('pi-background-tasks.monitor-state.v2');
const monitorProcess = process as NodeJS.Process & { [MONITOR_STATE]?: { pending: WeakSet<BgTask>; confirmed: WeakSet<BgTask> } };
const monitorState = monitorProcess[MONITOR_STATE] ??= { pending: new WeakSet<BgTask>(), confirmed: new WeakSet<BgTask>() };
const pendingRemoteAdmissions = monitorState.pending;
/** Capability gates in the persistent client and remote bridge reject before forwarding start. */
function isCapabilityRejection(error: unknown): error is Error {
  return error instanceof Error && error.message.includes('RESOURCE_SESSION_UNSUPPORTED:');
}

export class BackgroundTaskRegistry {
  private readonly taskClients = new WeakMap<BgTask, Pick<ReturnType<typeof durable.createClient>, 'get' | 'cancel'> & Partial<Pick<NonNullable<ReturnType<typeof captureRemote>>, 'id' | 'cwd' | 'root' | 'api' | 'release' | 'source' | 'pending'>>>();
  private readonly durableClient: ReturnType<typeof durable.createClient>;
  private readonly durableEnabled: boolean;
  private readonly restoredDurable = new WeakSet<BgTask>();
  private readonly anonymousOwner = `private-${randomBytes(24).toString('hex')}`;
  private ownerSession: string | undefined;
  matchesSession(ctx: Pick<BackgroundTaskContext, 'sessionId'>): boolean {
    return this.ownerSession === undefined || this.ownerSession === (ctx.sessionId?.trim() || this.anonymousOwner);
  }
  bindSession(ctx: Pick<BackgroundTaskContext, 'sessionId'>): string {
    const owner = ctx.sessionId?.trim() || this.anonymousOwner;
    if (this.ownerSession !== undefined && this.ownerSession !== owner) throw new Error('Background registry session mismatch');
    this.ownerSession = owner;
    return owner;
  }
  private readonly durableTasks = new WeakSet<BgTask>();
  private durablePollGeneration = 0;
  private durablePoll: ReturnType<typeof setTimeout> | undefined;
  private readonly tasks = new Map<string, BgTask>();
  private readonly deliveryReady = new WeakSet<BgTask>();
  private runtimeDir: RuntimeDir | undefined;
  private runtimeHistoryRestored = false;
  private shuttingDown = false;
  private hostBound = true;
  private readonly spawn: BackgroundTaskSpawn;
  private readonly killProcess: KillProcessFn;
  private readonly killTree: KillTreeFn;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly makeTaskIdFn: () => string;
  private readonly now: () => number;
  private readonly maxOutputBytes: number;
  private readonly maxRecentTasks: number;
  private readonly killGraceMs: number;
  private readonly stopWaitMs: number;
  private readonly logger: Pick<Console, 'error'>;
  private onChange: () => void;
  private sendCompletionNotification: CompletionNotificationSender;
  private getCompletionDeliveryState: CompletionDeliveryChecker | undefined;
  private notificationReserved = false;
  private nextNotificationAttempt = 0;
  private readonly notificationRetries = new WeakMap<BgTask, { attempts: number; nextRetry: number; error?: string }>();
  private publishTerminalSnapshot: (task: BgTaskSnapshot) => void;
  private readonly windowsKillStates = new WeakMap<BgTask, WindowsKillState>();

  private resolveExecution: BackgroundExecutionResolver | undefined;

  constructor(options: BackgroundTaskRegistryOptions) {
    this.durableClient = durable.createClient(options.env?.['PI_BG_SERVICE_DIR'] === undefined
      ? {} : { root: options.env['PI_BG_SERVICE_DIR'] });
    this.durableEnabled = options.spawn === undefined;
    this.resolveExecution = options.resolveExecution;
    this.spawn =
      options.spawn ?? ((command, args, spawnOptions) => nodeSpawn(command, args, spawnOptions));
    this.killProcess = options.killProcess ?? process.kill.bind(process);
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.killTree =
      options.killTree ??
      ((pid, phase, signal) => {
        const taskkillOptions: WindowsTaskkillOptions =
          signal === undefined ? { env: this.env } : { env: this.env, signal };
        return runWindowsTaskkill(pid, phase, taskkillOptions);
      });
    this.makeTaskIdFn = options.makeTaskId ?? defaultTaskId;
    this.now = options.now ?? Date.now;
    this.maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
    this.maxRecentTasks = options.maxRecentTasks ?? MAX_RECENT_TASKS;
    this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    this.stopWaitMs = options.stopWaitMs ?? STOP_WAIT_MS;
    this.logger = options.logger ?? console;
    this.onChange = options.onChange ?? noopOnChange;
    this.sendCompletionNotification = options.sendCompletionNotification;
    this.getCompletionDeliveryState = options.getCompletionDeliveryState;
    this.publishTerminalSnapshot = options.publishTerminal ?? noopOnChange;
  }

  setExecutionResolver(resolveExecution: BackgroundExecutionResolver): void {
    this.resolveExecution = resolveExecution;
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  setShuttingDown(value: boolean): void {
    this.shuttingDown = value;
    if (value) {
      for (const task of this.tasks.values()) {
        this.taskClients.get(task)?.release?.();
        if (this.durableTasks.has(task)) this.restoredDurable.add(task);
      }
    }
    if (value) this.durablePollGeneration++;
    if (value && this.durablePoll) clearTimeout(this.durablePoll);
    if (value) this.durablePoll = undefined;
    else this.scheduleDurablePoll();
  }

  detachHost(): void {
    for (const task of this.tasks.values()) this.taskClients.get(task)?.release?.();
    this.hostBound = false;
    this.durablePollGeneration++;
    if (this.durablePoll) clearTimeout(this.durablePoll);
    this.durablePoll = undefined;
    this.onChange = noopOnChange;
  }

  rebindHost(bindings: BackgroundTaskHostBindings): void {
    this.resolveExecution = bindings.resolveExecution;
    this.onChange = bindings.onChange ?? noopOnChange;
    this.sendCompletionNotification = bindings.sendCompletionNotification;
    this.getCompletionDeliveryState = bindings.getCompletionDeliveryState;
    this.publishTerminalSnapshot = bindings.publishTerminal ?? noopOnChange;
    this.hostBound = true;
    this.scheduleDurablePoll();
    this.onChange();
    for (const task of this.tasks.values()) {
      if (!this.deliveryReady.has(task)) continue;
      if (!task.terminalPublished) this.publishTerminal(task);
      if (!task.notified && task.notifyOnCompletion) {
        try {
          this.notifyCompletion(task);
          void this.writeMetadata(task).catch((error: unknown) => {
            this.logger.error(
              `[background-tasks] failed to persist rebound notification for ${task.id}:`,
              error,
            );
          });
        } catch (error) {
          this.logger.error(`[background-tasks] rebound notification failed for ${task.id}:`, error);
        }
      }
    }
    this.pruneOldTasks();
  }

  upgradeRemoteMonitors(): void {
    for (const task of this.tasks.values()) {
      const client = this.taskClients.get(task);
      if (!client?.root) continue;
      let provider: BackgroundExecutionProvider | undefined;
      // During handoff the SSH hook can still be detached. Discovery retries
      // once the replacement host advertises its runtime bundle.
      try { provider = this.resolveExecution?.(); } catch { continue; }
      if (!provider?.persistent) continue;
      this.rebindRemoteMonitor(task, provider, resolve(client.root, '../../../../'));
    }
  }

  private rebindRemoteMonitor(task: BgTask, provider: BackgroundExecutionProvider, localCwd: string): void {
    const client = this.taskClients.get(task);
    const owner = this.ownerSession;
    if (!client?.api || !owner || task.ownerSession !== owner || task.execution?.kind !== 'external' ||
        provider.id !== task.execution.id || provider.id !== client.id ||
        provider.cwd !== task.execution.cwd || provider.cwd !== client.cwd || !provider.persistent ||
        client.source === provider.persistent) return;
    const root = join(localCwd, '.pi', 'tasks', 'remote', createHash('sha256').update(JSON.stringify([provider.id, provider.cwd, owner])).digest('hex'));
    if (root !== client.root || dirname(task.outputAbsPath) !== root) return;
    // Clients from releases before the shared queue cannot hand over their queue.
    // Their get() joins the in-flight mirror sync, so the first sync of the
    // replacement waits behind it instead of appending the same bytes twice.
    let queue = client.pending;
    if (!queue) {
      queue = new Map<string, Promise<unknown>>();
      const drain = client.get(task.id, owner);
      drain.catch(() => undefined);
      queue.set(task.id, drain);
    }
    const remote = captureRemote(provider, localCwd, this.maxOutputBytes, owner,
      record => this.tasks.get(task.id) !== task || task.ownerSession !== record.ownerSession ||
        task.execution?.id !== provider.id || task.execution?.cwd !== record.cwd ||
        (!pendingRemoteAdmissions.has(task) && task.startTime !== record.startedAt), queue);
    if (!remote) return;
    this.taskClients.set(task, remote);
    client.release?.(task.id);
  }

  private forgottenLocalTasks = new Set<string>();

  async forgetTask(ctx: BackgroundTaskContext, exactFullId: string, options: { force?: boolean } = {}): Promise<BgTaskSnapshot & { admissionForgotten?: boolean }> {
    if (!this.matchesSession(ctx)) throw new Error('Background registry session mismatch');
    const task = this.tasks.get(exactFullId);
    if (!task) throw new Error('Exact persistent external task ID required, or exact terminal local task ID');
    if (task.execution?.kind !== 'external') {
      if (!this.ownerSession || task.ownerSession !== this.ownerSession) throw new Error('Background task owner mismatch');
      if (task.status === 'running') throw new Error('Cannot forget a running local task; wait for it to finish. Force does not stop processes.');
      (this.forgottenLocalTasks ??= new Set()).add(JSON.stringify([task.id, task.startTime]));
      this.durableTasks.delete(task);
      this.tasks.delete(task.id);
      this.notificationRetries.delete(task);
      if (task.terminalPublishRetryHandle) clearTimeout(task.terminalPublishRetryHandle);
      task.terminalPublishRetryHandle = undefined;
      this.deliveryReady.delete(task);
      this.durableRefreshFailures.delete(task);
      this.onChange();
      return snapshot(task);
    }
    if (task.lifetime !== 'persistent') throw new Error('Exact persistent external task ID required');
    const client = this.taskClients.get(task);
    const owner = this.ownerSession;
    if (!owner || task.ownerSession !== owner || !this.durableTasks.has(task) || !client?.root ||
        client.id !== task.execution.id || client.cwd !== task.execution.cwd || !client.cwd) throw new Error('Captured remote monitor identity mismatch');
    const pendingAdmission = pendingRemoteAdmissions.has(task);
    if (pendingAdmission && !options.force) throw new Error('Remote admission identity is not confirmed; wait for a valid remote record before forgetting, or use --force for memory-only removal');
    const root = client.root;
    const localCwd = resolve(ctx.cwd);
    const expectedRoot = join(localCwd, '.pi', 'tasks', 'remote', createHash('sha256').update(JSON.stringify([client.id, client.cwd, owner])).digest('hex'));
    if (resolve(root) !== expectedRoot || dirname(task.outputAbsPath) !== root) throw new Error('Background registry cache identity mismatch');
    // Forget identifies the retained monitor, not a remote process. Its captured
    // identity is sufficient even when both remote and cached metadata are gone.
    // Never broaden the exclusion to other incarnations sharing the same ID.
    if (!/^[\w-]{1,100}$/.test(task.id) || !Number.isFinite(task.startTime)) {
      throw new Error('Captured remote monitor incarnation is invalid');
    }
    // A provisional admission timestamp cannot safely identify a remote incarnation.
    if (!pendingAdmission) await monitorExclusion(root, localCwd, owner, task.execution.id, client.cwd, task.id, task.startTime).persist();
    pendingRemoteAdmissions.delete(task);
    if (this.tasks.get(task.id) === task) {
      client.release?.(task.id);
      this.durableTasks.delete(task);
      this.tasks.delete(task.id);
      this.notificationRetries.delete(task);
      if (task.terminalPublishRetryHandle) clearTimeout(task.terminalPublishRetryHandle);
      task.terminalPublishRetryHandle = undefined;
      this.deliveryReady.delete(task);
      this.durableRefreshFailures.delete(task);
      this.onChange();
    }
    return { ...snapshot(task), ...(pendingAdmission ? { admissionForgotten: true } : {}) };
  }

  allTasks(): BgTask[] {
    return [...this.tasks.values()];
  }

  snapshot(task: BgTask): BgTaskSnapshot {
    return snapshot(task);
  }

  async ensureRuntimeDir(ctx: BackgroundTaskContext): Promise<RuntimeDir> {
    this.bindSession(ctx);
    if (this.runtimeDir) return this.runtimeDir;
    const sessionId = sanitizePathSegment(this.bindSession(ctx));
    const runId = `${sessionId}-${String(process.pid)}`;
    const runtimeDirAbs = join(ctx.cwd, '.pi', 'tasks', runId);
    const runtimeDirDisplay = join('.pi', 'tasks', runId);
    await mkdir(runtimeDirAbs, { recursive: true });
    this.runtimeDir = { abs: runtimeDirAbs, display: runtimeDirDisplay };
    return this.runtimeDir;
  }

  private readonly remoteRestores = new Map<string, Promise<void>>();

  async schedule(ctx: BackgroundTaskContext, request: Omit<durable.ScheduleRequest, 'ownerSession'>): Promise<durable.ScheduleResult> {
    const ownerSession = this.bindSession(ctx);
    const provider = this.resolveExecution?.();
    if (provider) {
      if (!provider.persistent?.schedule) throw new Error('Remote provider does not support scheduling; no local fallback');
      return provider.persistent.schedule({...request, ownerSession, ...(provider.cwd ? {cwd:provider.cwd} : {}), ...(request.launch ? {launch:{...request.launch,cwd:provider.cwd ?? request.launch.cwd}} : {})});
    }
    return durable.createClient().schedule({...request, ownerSession, cwd:ctx.cwd});
  }

  async restoreRemoteTasks(ctx: BackgroundTaskContext): Promise<void> {
    const provider = this.resolveExecution?.();
    const key = JSON.stringify([provider?.id, provider?.cwd, ctx.cwd, this.durablePollGeneration]);
    const pending = this.remoteRestores.get(key);
    if (pending) return pending;
    const restore = this.restoreRemoteTasksOnce(ctx);
    this.remoteRestores.set(key, restore);
    try { await restore; }
    finally { if (this.remoteRestores.get(key) === restore) this.remoteRestores.delete(key); }
  }

  private async restoreRemoteTasksOnce(ctx: BackgroundTaskContext): Promise<void> {
    const provider = this.resolveExecution?.();
    const owner = this.bindSession(ctx);
    const capturedEndpoint = provider?.id;
    const capturedTasks = new Map<string, BgTask>();
    const remote = provider ? captureRemote(provider, ctx.cwd, this.maxOutputBytes, owner, record => {
      const task = capturedTasks.get(record.id);
      return !task || this.tasks.get(record.id) !== task || task.ownerSession !== record.ownerSession || task.execution?.id !== capturedEndpoint || task.execution?.cwd !== record.cwd || task.startTime !== record.startedAt;
    }) : undefined;
    if (!remote) return;
    const generation = this.durablePollGeneration;
    const valid = () => generation === this.durablePollGeneration && !this.shuttingDown && this.resolveExecution?.()?.id === remote.id && this.resolveExecution?.()?.cwd === remote.cwd;
    const records = await remote.api.list(remote.cwd, this.bindSession(ctx));
    if (!valid()) return;
    for (const record of records) {
      if (record.ownerSession !== this.ownerSession) continue;
      if (!/^[\w-]{1,100}$/.test(record.id) || record.cwd !== remote.cwd) throw new Error('Invalid remote discovery record');
      const exclusion = monitorExclusion(remote.root, ctx.cwd, owner, remote.id, remote.cwd, record.id, record.startedAt);
      const excluded = await exclusion.has();
      // No await between this process-local recheck and insertion: a negative
      // disk read may have completed just before a concurrent forget committed.
      if (excluded || exclusion.isRemembered()) continue;
      if (!valid()) return;
      const existing = this.tasks.get(record.id);
      if (existing) {
        if (existing.execution?.kind !== 'external' || existing.execution.id !== remote.id || existing.execution.cwd !== remote.cwd)
          throw new Error(`Remote task ID collision: ${record.id}`);
        if (existing.ownerSession === record.ownerSession &&
            (pendingRemoteAdmissions.has(existing) || existing.startTime === record.startedAt) && provider) {
          this.rebindRemoteMonitor(existing, provider, resolve(ctx.cwd));
        }
        continue;
      }
      const task: BgTask = { ownerSession: record.ownerSession, id: record.id, name: record.name, command: record.command,
        cwd: remote.cwd, status: 'running', outputPath: join(remote.root, `${record.id}.output`), outputAbsPath: join(remote.root, `${record.id}.output`), metadataAbsPath: join(remote.root, `${record.id}.output.json`),
        startTime: record.startedAt, bytesWritten: 0, isAgent: false, notified: false,
        notifyOnCompletion: record.notifyOnCompletion === true, triggerOnCompletion: record.triggerOnCompletion === true, waiters: [], lifetime: 'persistent',
        execution: { kind: 'external', id: remote.id, cwd: remote.cwd } };
      monitorState.confirmed.add(task);
      capturedTasks.set(task.id, task);
      this.taskClients.set(task, remote);
      this.restoredDurable.add(task);
      this.durableTasks.add(task);
      this.tasks.set(task.id, task);
      try {
        const fresh = record.status === 'running' ? await remote.get(record.id) : await remote.adapt(record);
        if (!valid()) return;
        this.applyDurableRecord(task, fresh);
      }
      catch (error) { if (!valid() || this.tasks.get(task.id) !== task) return; task.error = `Remote task unavailable: ${String(error)}`; }
    }
    this.scheduleDurablePoll();
    this.onChange();
  }

  async restoreDurableTasks(ctx: BackgroundTaskContext): Promise<void> {
    const owner = this.bindSession(ctx);
    if (!this.durableEnabled) return;
    const generation = this.durablePollGeneration;
    const records = await this.durableClient.list(ctx.cwd, owner);
    if (generation !== this.durablePollGeneration || this.shuttingDown) return;
    for (const diagnostic of records.diagnostics ?? []) {
      this.logger.error(`Persistent task ${diagnostic.id}: ${diagnostic.message}`);
    }
    for (const record of records) {
      if (record.ownerSession !== owner || this.tasks.has(record.id) || this.forgottenLocalTasks?.has(JSON.stringify([record.id, record.startedAt]))) continue;
      const task: BgTask = {
        ownerSession: owner,
        id: record.id,
        name: record.name,
        command: record.command,
        description: record.description,
        cwd: record.cwd,
        status: 'running',
        outputPath: record.outputFile,
        outputAbsPath: record.outputFile,
        metadataAbsPath: join(record.outputFile, '..', 'record.json'),
        startTime: record.startedAt,
        bytesWritten: record.outputBytes ?? 0,
        isAgent: false,
        notified: false,
        notifyOnCompletion: record.notifyOnCompletion === true,
        triggerOnCompletion: record.triggerOnCompletion === true,
        waiters: [],
      };
      this.restoredDurable.add(task);
      this.durableTasks.add(task);
      this.tasks.set(task.id, task);
      this.applyDurableRecord(task, record);
    }
    this.scheduleDurablePoll();
    this.pruneOldTasks();
  }

  private applyDurableRecord(task: BgTask, record: durable.TaskRecord | null): void {
    if (record === null) throw new Error('Legacy task admission is unavailable');
    if (this.tasks.get(task.id) !== task) return;
    if (record.ownerSession !== this.ownerSession || task.ownerSession !== this.ownerSession) throw new Error('Persistent task owner mismatch');
    this.durableRefreshFailures.delete(task);
    task.scheduleId = record.scheduleId;
    task.runIndex = record.runIndex;
    if (task.status !== 'running') return;
    task.sources = record.sources;
    task.name = record.name;
    task.command = record.command;
    task.description = record.description;
    if (record.notifyOnCompletion !== undefined) task.notifyOnCompletion = record.notifyOnCompletion && !(record.notificationPolicy === 'failure' && record.status === 'completed');
    if (record.triggerOnCompletion !== undefined) task.triggerOnCompletion = record.triggerOnCompletion;
    task.slurm = record.slurm;
    task.lifetime = 'persistent';
    if (task.execution?.kind !== 'external') task.execution = { kind: 'local', id: 'local', cwd: record.cwd };
    task.metadataAbsPath = task.execution?.kind === 'external' ? `${record.outputFile}.json` : join(record.outputFile, '..', 'record.json');
    task.bytesWritten = record.outputBytes ?? task.bytesWritten;
    task.signal = record.signal;
    task.outputPath = record.outputFile;
    task.outputAbsPath = record.outputFile;
    task.startTime = record.startedAt;
    pendingRemoteAdmissions.delete(task);
    monitorState.confirmed.add(task);
    task.status = record.status;
    task.endTime = record.finishedAt;
    task.exitCode = record.exitCode;
    task.error = record.diagnostic === 'timeout' && task.timeoutSeconds !== undefined
      ? `Timed out after ${task.timeoutSeconds}s`
      : record.diagnostic === 'output-cap'
        ? `Output exceeded cap of ${formatSize(this.maxOutputBytes)}`
        : record.diagnostic ?? (record.status === 'failed'
          ? `Exited with code ${record.exitCode ?? 'null'}${record.signal ? ` (${record.signal})` : ''}`
          : undefined);
    const metadataReady = task.execution?.kind === 'external' ? this.writeMetadata(task) : Promise.resolve();
    void metadataReady.catch(error => this.logger.error('Remote cache metadata failed', error));
    if (task.status !== 'running') {
      task.finalized = true;
      for (const waiter of task.waiters.splice(0)) waiter();
      {
        const deliver = async () => {
          await metadataReady;
          await task.terminalPublicationGate;
          if (this.tasks.get(task.id) !== task) return;
          this.deliveryReady.add(task);
          if (this.shuttingDown) return;
          this.publishTerminal(task);
          this.notifyCompletion(task);
        };
        void deliver().catch(error => this.logger.error('Durable task delivery failed', error));
      }
    }
    this.onChange();
  }

  private readonly durableRefreshFailures = new WeakMap<BgTask, { attempts: number; nextRetry: number; message: string }>();
  private durablePollCursor = 0;
  private readonly durableRefreshing = new Set<BgTask>();
  private scheduleDurablePoll(): void {
    if (this.durablePoll || this.shuttingDown || !this.hostBound) return;
    const generation = this.durablePollGeneration;
    this.durablePoll = setTimeout(() => {
      this.durablePoll = undefined;
      const candidates = [...this.tasks.values()].filter(task => this.durableTasks.has(task) && task.status === 'running');
      for (let index = 0; index < candidates.length; index++) {
        if (this.durableRefreshing.size >= 4) break;
        const task = candidates[this.durablePollCursor % candidates.length];
        this.durablePollCursor++;
        if (task === undefined) continue;
        if (this.durableRefreshing.has(task)) continue;
        if ((this.durableRefreshFailures.get(task)?.nextRetry ?? 0) > this.now()) continue;
        this.durableRefreshing.add(task);
        void (this.taskClients.get(task) ?? this.durableClient).get(task.id, task.ownerSession).then(record => {
          if (generation === this.durablePollGeneration) this.applyDurableRecord(task, record);
        }).catch(error => {
          if (generation !== this.durablePollGeneration || this.tasks.get(task.id) !== task) return;
          const previous = this.durableRefreshFailures.get(task);
          const attempts = Math.min((previous?.attempts ?? 0) + 1, 5);
          const diagnostic = BackgroundTaskRegistry.errorMessage(error).slice(0, 12288) || 'Unknown error';
          this.durableRefreshFailures.set(task, {
            attempts,
            nextRetry: this.now() + Math.min(2000 * 2 ** (attempts - 1), 30000),
            message: diagnostic,
          });
          if (previous?.message !== diagnostic) {
            task.error = `Persistent task unavailable: ${diagnostic}`;
            this.onChange();
            // Poll availability belongs to task status/logs, not the host TUI logger.
            // A failed read cannot establish terminal state or authorize mutation replay.
          }
        }).finally(() => {
          this.durableRefreshing.delete(task);
        });
      }
      for (const task of this.tasks.values()) this.notifyCompletion(task);
      this.pruneOldTasks();
      this.scheduleDurablePoll();
    }, 1000);
    this.durablePoll.unref();
  }

  async restoreTerminalTasks(ctx: BackgroundTaskContext): Promise<number> {
    if (this.runtimeHistoryRestored) return 0;
    const dir = await this.ensureRuntimeDir(ctx);
    const recovered: BgTask[] = [];
    let entries: string[];
    try {
      entries = await readdir(dir.abs);
    } catch (error) {
      throw new Error(
        `Cannot read background task runtime directory ${dir.display}: ${BackgroundTaskRegistry.errorMessage(error)}`,
      );
    }

    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const id = entry.slice(0, -'.json'.length);
      if (!/^b[a-zA-Z0-9_.-]+$/u.test(id) || this.tasks.has(id)) continue;
      const metadataAbsPath = join(dir.abs, entry);
      try {
        const value: unknown = JSON.parse(await readFile(metadataAbsPath, 'utf8'));
        const restored = this.restoreTerminalTask(value, id, dir, ctx);
        if (restored !== undefined) recovered.push(restored);
      } catch (error) {
        this.logger.error(
          `[background-tasks] cannot restore task metadata ${metadataAbsPath}:`,
          error,
        );
      }
    }

    recovered.sort((left, right) => left.startTime - right.startTime);
    for (const task of recovered) {
      this.tasks.set(task.id, task);
      this.deliveryReady.add(task);
    }
    this.runtimeHistoryRestored = true;
    this.pruneOldTasks();
    if (recovered.length > 0) this.onChange();
    return recovered.length;
  }

  async startTask(
    ctx: BackgroundTaskContext,
    command: string,
    options: StartTaskOptions = {},
  ): Promise<BgTask> {
    const ownerSession = this.bindSession(ctx);
    const normalizedCommand = command.trim();
    if (!normalizedCommand) throw new Error('Background command is empty');
    if (this.shuttingDown)
      throw new Error('Cannot start a background task while Pi is shutting down');

    const execution = this.resolveExecution?.();
    const admittedCwd = ctx.cwd;
    if (execution !== undefined && (
      execution === null || typeof execution !== 'object' ||
      typeof execution.spawn !== 'function' ||
      (execution.id !== undefined && (typeof execution.id !== 'string' || !execution.id.trim())) ||
      (execution.cwd !== undefined && (typeof execution.cwd !== 'string' || !execution.cwd.trim()))
    )) throw new Error('Invalid background execution provider');
    const descriptor = execution
      ? { kind: 'external' as const, id: execution.id ?? 'external', ...(execution.cwd !== undefined ? { cwd: execution.cwd } : {}) }
      : { kind: 'local' as const, id: 'local', cwd: admittedCwd };
    const isAgent = options.isAgent ?? false;
    if (options.slurm) validateMonitorAttach(options.slurm);
    if (options.slurm && (isAgent || (!execution && !options.localSlurm) || (execution && !execution.persistent) || (!execution && !this.durableEnabled)))
      throw new Error('Slurm attach requires a persistent remote provider or explicit localSlurm:true');
    if (execution && isAgent) throw new Error('External bg_run requires isAgent:false');
    let remote = execution ? captureRemote(execution, admittedCwd, this.maxOutputBytes, ownerSession, record => this.tasks.get(record.id) !== task || task.ownerSession !== record.ownerSession || task.execution?.id !== descriptor.id || task.execution.cwd !== record.cwd || (!pendingRemoteAdmissions.has(task) && task.startTime !== record.startedAt)) : undefined;
    const externalSpawn = execution?.spawn.bind(execution);
    const baseInvocation = execution
      ? { shell: '', args: [], dialect: 'posix' as const, windowsVerbatimArguments: false }
      : shellInvocation(normalizedCommand, this.platform, this.env);
    const piTelemetryRequested = isAgent && commandMayLaunchPiAgent(normalizedCommand, this.env);
    const piTelemetryLaunch =
      piTelemetryRequested && baseInvocation.dialect === 'posix'
        ? resolvePiLaunch({ platform: this.platform })
        : undefined;

    const dir = await this.ensureRuntimeDir({ ...ctx, cwd: admittedCwd });
    const id = this.makeTaskIdFn();
    const outputAbsPath = join(dir.abs, `${id}.output`);
    const metadataAbsPath = join(dir.abs, `${id}.json`);
    const outputPath = join(dir.display, `${id}.output`);
    const timeoutSeconds =
      typeof options.timeoutSeconds === 'number' &&
      Number.isFinite(options.timeoutSeconds) &&
      options.timeoutSeconds > 0
        ? Math.floor(options.timeoutSeconds)
        : undefined;
    const taskName =
      normalizeTaskName(options.name) ??
      normalizeTaskName(options.description) ??
      deriveTaskNameFromCommand(normalizedCommand);
    const trimmedDescription = options.description?.trim();
    const description =
      trimmedDescription && trimmedDescription.length > 0 ? trimmedDescription : undefined;

    const task: BgTask = {
      id,
      ownerSession,
      name: taskName,
      command: normalizedCommand,
      description,
      status: 'running',
      outputPath,
      outputAbsPath,
      metadataAbsPath,
      cwd: ctx.cwd,
      startTime: this.now(),
      exitCode: undefined,
      pid: undefined,
      bytesWritten: 0,
      isAgent,
      notified: false,
      notifyOnCompletion: options.notifyOnCompletion ?? true,
      triggerOnCompletion: options.triggerOnCompletion ?? false,
      timeoutSeconds,
      terminalPublicationGate: options.terminalPublicationGate,
      waiters: [],
    };
    task.execution = descriptor;
    task.cwd = admittedCwd;
    if (execution) task.managedStopWaitMs = 10000;
    if (remote) {
      if (this.tasks.has(id)) throw new Error(`Background task ID collision: ${id}`);
      task.cwd = remote.cwd;
      task.outputAbsPath = join(remote.root, `${id}.output`);
      task.outputPath = task.outputAbsPath;
      task.metadataAbsPath = `${task.outputAbsPath}.json`;
      task.lifetime = 'persistent';
      pendingRemoteAdmissions.add(task);
      this.taskClients.set(task, remote);
      this.durableTasks.add(task);
      this.tasks.set(id, task);
      this.scheduleDurablePoll();
      try {
        const record = await remote.api.start({ id, cwd: remote.cwd, name: taskName,
          command: normalizedCommand, description, sources: options.sources, slurm: options.slurm, timeoutSeconds: timeoutSeconds ?? 0,
          maxOutputBytes: this.maxOutputBytes, ownerSession,
          notifyOnCompletion: task.notifyOnCompletion, triggerOnCompletion: task.triggerOnCompletion });
        // A forced forget may have detached this admission while start was pending.
        // Check before the Slurm ID rebinding path can insert it again.
        if (this.tasks.get(task.id) !== task) return task;
        if (record.id !== id) {
          if (!options.slurm) throw new Error('Remote task ID mismatch');
          this.tasks.delete(id);
          const existing = this.tasks.get(record.id);
          if (existing) { this.durableTasks.delete(task); this.taskClients.delete(task); return existing; }
          task.id = record.id;
          this.tasks.set(task.id, task);
          if (record.cwd !== remote.cwd) {
            descriptor.cwd = record.cwd;
            task.cwd = record.cwd;
            const original = remote;
            const rebound = captureRemote({id: original.id, cwd: record.cwd, persistent: this.taskClients.get(task)?.source ?? original.source ?? original.api, spawn() { throw new Error('Persistent monitor cannot spawn'); }}, admittedCwd, this.maxOutputBytes, ownerSession,
              value => this.tasks.get(value.id) !== task || task.ownerSession !== value.ownerSession || (!pendingRemoteAdmissions.has(task) && task.startTime !== value.startedAt), original.pending);
            if (!rebound) throw new Error('Persistent monitor client unavailable');
            remote = rebound;
            this.taskClients.set(task, remote);
          }
        }
        this.applyDurableRecord(task, await remote.adapt(record));
      } catch (error) {
        if (this.tasks.get(task.id) !== task) return task;
        if (isCapabilityRejection(error) || String(error).includes('REQUEST_NOT_SENT:')) {
          // Rejected before the start request was forwarded: nothing was admitted.
          this.tasks.delete(task.id); this.durableTasks.delete(task); this.taskClients.delete(task); pendingRemoteAdmissions.delete(task);
          this.onChange();
          throw error;
        }
        try {
          let recovered = false;
          const probeDeadline = Date.now() + 9500;
          for (const delay of [0, 250, 750, 1500]) {
            if (delay) await new Promise<void>(resolve => setTimeout(resolve, delay));
            const budget = Math.min(2000, probeDeadline - Date.now());
            if (budget <= 0) break;
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              const record = await Promise.race([remote.get(task.id), new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error('Admission probe timeout')), budget);
              })]);
              this.applyDurableRecord(task, record); recovered = true; break;
            }
            catch { /* Probe only; admission is never replayed. */ }
            finally { if (timer) clearTimeout(timer); }
          }
          if (!recovered) throw new Error('Admission could not be verified');
        }
        catch {
          if (this.tasks.get(task.id) !== task) return task;
          task.error = `Admission uncertain for task ${task.id}: ${String(error)}. Inspect this ID; do not retry the command.`;
          this.onChange();
          throw new Error(task.error);
        }
      }
      return task;
    }
    if (!execution && !isAgent && this.durableEnabled) {
      const taskEnvironment: Record<string, string> = {};
      for (const [key, value] of Object.entries(this.env)) {
        if (value !== undefined) taskEnvironment[key] = value;
      }
      this.durableTasks.add(task);
      this.tasks.set(id, task);
      this.scheduleDurablePoll();
      try {
        const record = await this.durableClient.start({
          id,
          sources: options.sources,
          slurm: options.slurm,
          cwd: admittedCwd,
          name: taskName,
          command: normalizedCommand,
          ...(description === undefined ? {} : { description }),
          shell: baseInvocation.shell,
          args: baseInvocation.args,
          windowsVerbatimArguments: baseInvocation.windowsVerbatimArguments,
          env: taskEnvironment,
          timeoutSeconds: timeoutSeconds ?? 0,
          maxOutputBytes: this.maxOutputBytes,
          ownerSession,
          notifyOnCompletion: task.notifyOnCompletion,
          triggerOnCompletion: task.triggerOnCompletion,
        });
        if (record.id !== id && options.slurm) {
          this.tasks.delete(id);
          const existing = this.tasks.get(record.id);
          if (existing) { this.durableTasks.delete(task); this.taskClients.delete(task); return existing; }
          task.id = record.id;
          this.tasks.set(task.id, task);
        }
        this.applyDurableRecord(task, record);
      } catch (error) {
        if (error instanceof Error && /^(Invalid start request|Invalid task id|Task metadata exceeds 12000 byte limit)$/.test(error.message)) {
          this.tasks.delete(id);
          throw error;
        }
        if (isCapabilityRejection(error)) {
          this.tasks.delete(id); this.durableTasks.delete(task);
          this.onChange();
          throw error;
        }
        try {
          this.applyDurableRecord(task, await this.durableClient.get(id, ownerSession));
        } catch {
          task.error = `Admission uncertain for task ${id}: ${error instanceof Error ? error.message : String(error)}. Inspect this task ID; do not retry the command.`;
          this.onChange();
          throw new Error(task.error);
        }
      }
      this.scheduleDurablePoll();
      this.onChange();
      return task;
    }
    this.tasks.set(id, task);

    const stream = createWriteStream(outputAbsPath, { flags: 'a', encoding: 'utf8' });
    task.stream = stream;
    stream.on('error', (error) => {
      task.error = `Output file write failed: ${error.message}`;
      if (task.status === 'running') {
        task.killKind = 'output_cap';
        try {
          this.requestKill(task, 'SIGTERM');
        } catch (killError) {
          void this.finalizeTask(
            task,
            'failed',
            null,
            undefined,
            `${task.error}; kill failed: ${killError instanceof Error ? killError.message : String(killError)}`,
          );
        }
      }
    });

    try {
      if (this.shuttingDown) throw new Error('Cannot launch task while Pi is shutting down');
      let commandToSpawn = normalizedCommand;
      if (piTelemetryRequested) {
        if (baseInvocation.dialect === 'posix') {
          if (piTelemetryLaunch === undefined)
            throw new Error('Pi telemetry launch spec was not resolved');
          const wrapperAbsPath = join(dir.abs, `${id}.pi-telemetry-wrapper.cjs`);
          await writeFile(
            wrapperAbsPath,
            createPiTelemetryWrapperSource(buildModelWindowIndex(ctx), piTelemetryLaunch),
            'utf8',
          );
          commandToSpawn = `pi() { ${shellQuote(process.execPath)} ${shellQuote(wrapperAbsPath)} "$@"; }\n${normalizedCommand}`;
          task.telemetryWrapped = true;
        } else {
          task.telemetryUnavailableReason = WIN32_CMD_PI_TELEMETRY_UNAVAILABLE_REASON;
        }
      }
      const invocation =
        commandToSpawn === normalizedCommand
          ? baseInvocation
          : shellInvocation(commandToSpawn, this.platform, this.env);
      const child = externalSpawn ? externalSpawn(normalizedCommand, isAgent) : this.spawn(invocation.shell, invocation.args, {
        cwd: admittedCwd,
        detached: this.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: this.env,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      });

      task.child = child;
      task.pid = execution ? undefined : child.pid;

      child.stdout?.on('data', (data) => {
        this.appendChildOutput(task, data, 'stdout');
      });
      child.stderr?.on('data', (data) => {
        this.appendChildOutput(task, data, 'stderr');
      });

      child.on('error', (error) => {
        this.writeNotice(task, `\n[background task spawn error: ${error.message}]\n`);
        void this.finalizeTask(task, 'failed', null, undefined, execution ? `Remote outcome unknown: ${error.message}` : error.message);
      });

      child.on('close', (code, signalName) => {
        if (execution && code === null && signalName === null) {
          void this.finalizeTask(task, 'failed', null, undefined, 'Remote outcome unknown: missing verified exit status');
          return;
        }
        let status: TaskStatus;
        let error: string | undefined;
        if (task.killKind === 'user' || task.killKind === 'shutdown') {
          status = 'killed';
        } else if (task.killKind === 'timeout') {
          status = 'failed';
          error = task.error ?? `Timed out after ${String(timeoutSeconds)}s`;
        } else if (task.killKind === 'output_cap') {
          status = 'failed';
          error = task.error ?? `Output exceeded cap of ${formatSize(this.maxOutputBytes)}`;
        } else if (execution ? code === 0 && !signalName : (code ?? 0) === 0) {
          status = 'completed';
        } else {
          status = 'failed';
          const exitCode = code === null ? 'null' : String(code);
          error = `Exited with code ${exitCode}${signalName ? ` (${signalName})` : ''}`;
        }
        void this.finalizeTask(task, status, code, signalName, error);
      });

      if (task.killKind) this.requestKill(task, 'SIGTERM');
      if (this.shuttingDown && !task.killKind) {
        task.killKind = 'shutdown';
        this.requestKill(task, 'SIGTERM');
      }
      if (timeoutSeconds !== undefined) {
        task.timeoutHandle = setTimeout(() => {
          if (task.status !== 'running') return;
          task.killKind = 'timeout';
          task.error = `Timed out after ${String(timeoutSeconds)}s`;
          this.writeNotice(task, `\n[background task timeout: ${task.error}]\n`);
          try {
            this.requestKill(task, 'SIGTERM');
          } catch (error) {
            void this.finalizeTask(
              task,
              'failed',
              null,
              undefined,
              `${task.error}; kill failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }, timeoutSeconds * 1000);
      }

      await this.writeMetadata(task);
      this.onChange();
      return task;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.writeNotice(task, `\n[background task spawn exception: ${message}]\n`);
      if (execution && task.child && !task.finalized) {
        task.killKind = 'shutdown';
        this.requestKill(task, 'SIGTERM');
        await this.waitForEnd(task, 10000);
      }
      await this.finalizeTask(task, 'failed', null, undefined, execution ? `Remote outcome unknown: ${message}` : message);
      throw new Error(`Failed to start background task: ${message}`);
    }
  }

  /**
   * Track an in-process asynchronous workflow through the same durable task,
   * notification, status, log, and cancellation surfaces as child processes.
   * The supplied completion promise must own all workflow cleanup before it
   * settles; terminal publication happens only after that settlement.
   */
  async startManagedTask(
    ctx: BackgroundTaskContext,
    request: StartManagedTaskOptions,
  ): Promise<BgTask> {
    this.bindSession(ctx);
    if (this.resolveExecution?.() !== undefined) throw new Error('Managed tasks require local execution');
    if (this.shuttingDown)
      throw new Error('Cannot start a managed background task while Pi is shutting down');
    if (!/^[a-zA-Z0-9_.-]+$/u.test(request.id))
      throw new Error(`Managed background task id is invalid: ${request.id}`);
    if (this.tasks.has(request.id))
      throw new Error(`Background task id already exists: ${request.id}`);

    const dir = await this.ensureRuntimeDir(ctx);
    const outputAbsPath = join(dir.abs, `${request.id}.output`);
    const metadataAbsPath = join(dir.abs, `${request.id}.json`);
    const outputPath = join(dir.display, `${request.id}.output`);
    const task: BgTask = {
      id: request.id,
      ownerSession: this.ownerSession,
      name: normalizeTaskName(request.name) ?? 'Managed background task',
      command: request.command,
      description: request.description,
      status: 'running',
      outputPath,
      outputAbsPath,
      metadataAbsPath,
      cwd: ctx.cwd,
      startTime: this.now(),
      exitCode: undefined,
      pid: undefined,
      bytesWritten: 0,
      isAgent: request.isAgent,
      notified: false,
      notifyOnCompletion: request.notifyOnCompletion,
      triggerOnCompletion: request.triggerOnCompletion,
      managedCancel: request.cancel,
      managedStopWaitMs: request.stopWaitMs,
      terminalPublicationGate: request.terminalPublicationGate,
      waiters: [],
    };
    this.tasks.set(task.id, task);
    const stream = createWriteStream(outputAbsPath, { flags: 'a', encoding: 'utf8' });
    task.stream = stream;
    stream.on('error', (error) => {
      task.error = `Output file write failed: ${error.message}`;
      if (task.status === 'running' && !task.managedCancelRequested) {
        task.managedCancelRequested = true;
        try {
          request.cancel();
        } catch (cancelError) {
          task.error = `${task.error}; cancellation failed: ${BackgroundTaskRegistry.errorMessage(cancelError)}`;
        }
      }
    });

    try {
      await this.writeMetadata(task);
      this.onChange();
    } catch (error) {
      this.tasks.delete(task.id);
      if (!stream.destroyed) stream.destroy();
      try {
        request.cancel();
      } catch (cancelError) {
        this.logger.error(
          `[background-tasks] managed task cancellation after metadata failure also failed for ${task.id}:`,
          cancelError,
        );
      }
      throw new Error(
        `Failed to register managed background task: ${BackgroundTaskRegistry.errorMessage(error)}`,
      );
    }

    void request.completion
      .then(
        () => this.finalizeTask(task, 'completed', 0),
        (error: unknown) => {
          const message = BackgroundTaskRegistry.errorMessage(error);
          const killed = task.killKind === 'user' || task.killKind === 'shutdown';
          return this.finalizeTask(task, killed ? 'killed' : 'failed', null, undefined, message);
        },
      )
      .catch((error: unknown) => {
        this.logger.error(
          `[background-tasks] managed task finalization failed for ${task.id}:`,
          error,
        );
      });
    return task;
  }

  async updateManagedTask(task: BgTask, state: string, line?: string): Promise<void> {
    if (task.status !== 'running') return;
    void state;
    if (line !== undefined && line.length > 0) this.writeNotice(task, `${line}\n`);
    await this.writeMetadata(task);
    this.onChange();
  }


  async startAttestedPiTask(
    ctx: BackgroundTaskContext,
    request: StartAttestedPiTaskOptions,
  ): Promise<BgTask> {
    this.bindSession(ctx);
    if (this.resolveExecution?.() !== undefined) throw new Error('Attested Pi tasks require local execution');
    if (this.shuttingDown)
      throw new Error('Cannot start an attested Pi task while Pi is shutting down');

    const attributionExtensionPath =
      request.provider === 'anthropic' ? resolveAnthropicAttributionExtensionPath() : undefined;
    const argv = buildAttestedPiArgv(request, attributionExtensionPath);
    const attestedPiLaunch = resolvePiLaunch({ platform: this.platform });
    assertWindowsCommandLineWithinLimit(
      attestedPiLaunch,
      argv.slice(1),
      this.platform,
      'attested-pi-run',
    );

    const dir = await this.ensureRuntimeDir(ctx);
    const id = makeAttestedTaskId();
    if (!ATTESTED_TASK_ID_PATTERN.test(id))
      throw new Error('Generated attested task id is invalid');
    const paths = makeAttestedTaskPaths(dir.abs, dir.display, id);
    const promptBytes = Buffer.from(request.prompt, 'utf8');
    const reportAbsPath = await resolveReportPath(ctx.cwd, request.reportPath);
    const auth = observePiOAuth(ctx, request.provider, request.model);
    const repoRootRealpath = await gitRepoRoot(ctx.cwd);
    const cwdRealpath = await realpath(ctx.cwd);
    const startAuthority = await gitAuthoritySnapshot(ctx.cwd);
    if (!startAuthority.clean)
      throw new Error('Attested Pi task requires a clean worktree at start');
    const timeoutSeconds =
      typeof request.timeoutSeconds === 'number' &&
      Number.isFinite(request.timeoutSeconds) &&
      request.timeoutSeconds > 0
        ? Math.floor(request.timeoutSeconds)
        : undefined;

    const task: BgTask = {
      id,
      ownerSession: this.ownerSession,
      name: normalizeTaskName(request.name) ?? 'Attested Pi task',
      command: argv.map(shellQuote).join(' '),
      status: 'running',
      outputPath: paths.outputPath,
      outputAbsPath: paths.outputAbsPath,
      metadataAbsPath: paths.metadataAbsPath,
      eventsAbsPath: paths.eventsAbsPath,
      stderrAbsPath: paths.stderrAbsPath,
      wrapperAbsPath: paths.wrapperAbsPath,
      attestationAbsPath: paths.attestationAbsPath,
      cwd: ctx.cwd,
      startTime: this.now(),
      exitCode: undefined,
      pid: undefined,
      bytesWritten: 0,
      isAgent: true,
      notified: false,
      notifyOnCompletion: false,
      triggerOnCompletion: false,
      timeoutSeconds,
      attestationPath: paths.attestationPath,
      attestedPi: {
        eventsPath: paths.eventsPath,
        stderrPath: paths.stderrPath,
        wrapperPath: paths.wrapperPath,
        attestationPath: paths.attestationPath,
      },
      waiters: [],
    };
    this.tasks.set(id, task);

    await writeFileFsynced(paths.outputAbsPath, '');
    await writeFileFsynced(paths.eventsAbsPath, '');
    await writeFileFsynced(paths.stderrAbsPath, '');
    await writeFileFsynced(
      paths.wrapperAbsPath,
      'direct-spawn attested Pi task; no shell telemetry wrapper is used\n',
    );
    await this.writeMetadata(task);

    const captured = spawnAndCapturePi(
      this.spawn,
      argv,
      {
        cwd: ctx.cwd,
        detached: this.platform !== 'win32',
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: attestedPiChildEnv(this.env),
        windowsHide: true,
      },
      this.platform,
      attestedPiLaunch,
    );
    task.child = captured.child;
    task.pid = captured.child.pid;
    await this.writeMetadata(task);
    this.onChange();

    captured.child.on('error', (error) => {
      void this.finalizeAttestedPiTask(
        task,
        paths,
        argv,
        cwdRealpath,
        repoRootRealpath,
        startAuthority,
        auth,
        promptBytes,
        reportAbsPath,
        captured.stdoutChunks,
        captured.stderrChunks,
        'failed',
        null,
        null,
        error.message,
      );
    });

    captured.child.on('close', (code, signalName) => {
      let status: TaskStatus = (code ?? 0) === 0 && signalName === null ? 'completed' : 'failed';
      let error: string | undefined;
      if (task.killKind === 'timeout') {
        status = 'failed';
        error = task.error ?? `Timed out after ${String(timeoutSeconds)}s`;
      } else if (task.killKind === 'user' || task.killKind === 'shutdown') {
        status = 'killed';
        error = task.error;
      } else if (status === 'failed') {
        const exitCode = code === null ? 'null' : String(code);
        error = `Exited with code ${exitCode}${signalName ? ` (${signalName})` : ''}`;
      }
      void this.finalizeAttestedPiTask(
        task,
        paths,
        argv,
        cwdRealpath,
        repoRootRealpath,
        startAuthority,
        auth,
        promptBytes,
        reportAbsPath,
        captured.stdoutChunks,
        captured.stderrChunks,
        status,
        code,
        signalName,
        error,
      );
    });

    if (timeoutSeconds !== undefined) {
      task.timeoutHandle = setTimeout(() => {
        if (task.status !== 'running') return;
        task.killKind = 'timeout';
        task.error = `Timed out after ${String(timeoutSeconds)}s`;
        try {
          this.requestKill(task, 'SIGTERM');
        } catch (error) {
          void this.finalizeAttestedPiTask(
            task,
            paths,
            argv,
            cwdRealpath,
            repoRootRealpath,
            startAuthority,
            auth,
            promptBytes,
            reportAbsPath,
            captured.stdoutChunks,
            captured.stderrChunks,
            'failed',
            null,
            null,
            error instanceof Error ? error.message : String(error),
          );
        }
      }, timeoutSeconds * 1000);
    }

    return task;
  }

  private async finalizeAttestedPiTask(
    task: BgTask,
    paths: ReturnType<typeof makeAttestedTaskPaths>,
    argv: string[],
    cwdRealpath: string,
    repoRootRealpath: string,
    startAuthority: Awaited<ReturnType<typeof gitAuthoritySnapshot>>,
    auth: ReturnType<typeof observePiOAuth>,
    promptBytes: Buffer,
    reportAbsPath: string,
    stdoutChunks: Buffer[],
    stderrChunks: Buffer[],
    status: TaskStatus,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    error?: string,
  ): Promise<void> {
    if (task.finalized) return;
    task.finalized = true;
    if (task.timeoutHandle) clearTimeout(task.timeoutHandle);
    if (task.killEscalationTimer !== undefined) {
      clearTimeout(task.killEscalationTimer);
      task.killEscalationTimer = undefined;
    }
    let finalStatus = status;
    let finalError = error;
    const forceFailure = await this.awaitWindowsForceBeforeTerminal(task);
    if (forceFailure !== undefined) {
      finalStatus = 'failed';
      finalError = BackgroundTaskRegistry.appendTaskError(finalError, forceFailure.message);
    }
    task.exitCode = exitCode;
    task.signal = signal;
    task.endTime = this.now();
    if (finalError) task.error = finalError;

    const rawEvents = Buffer.concat(stdoutChunks);
    const rawStderr = Buffer.concat(stderrChunks);
    await writeFileFsynced(paths.eventsAbsPath, rawEvents);
    await writeFileFsynced(paths.stderrAbsPath, rawStderr);

    let parsed: ReturnType<typeof parsePiJsonEvents> | undefined;
    if (finalStatus === 'completed') {
      try {
        parsed = parsePiJsonEvents(rawEvents);
        task.model = parsed.providerScopedModelId;
        task.tokenUsage = {
          input: parsed.tokenUsage.input,
          output: parsed.tokenUsage.output,
          cacheRead: parsed.tokenUsage.cacheRead,
          cacheWrite: parsed.tokenUsage.cacheWrite,
          totalTokens: parsed.tokenUsage.totalTokens,
        };
        if (parsed.tokenUsage.costTotal !== undefined)
          task.tokenUsage.costTotal = parsed.tokenUsage.costTotal;
        task.toolUsage = parsed.toolUsage;
        const outputBytes = Buffer.from(parsed.humanTranscript, 'utf8');
        task.bytesWritten = outputBytes.length;
        await writeFileFsynced(paths.outputAbsPath, outputBytes);
      } catch (parseError) {
        finalStatus = 'failed';
        task.error = parseError instanceof Error ? parseError.message : String(parseError);
        const outputBytes = Buffer.from(`[attested Pi task error: ${task.error}]\n`, 'utf8');
        task.bytesWritten = outputBytes.length;
        await writeFileFsynced(paths.outputAbsPath, outputBytes);
      }
    } else {
      const outputBytes = Buffer.from(rawStderr.toString('utf8'), 'utf8');
      task.bytesWritten = outputBytes.length;
      await writeFileFsynced(paths.outputAbsPath, outputBytes);
    }

    try {
      if (finalStatus === 'completed' && parsed) {
        const finishAuthority = await gitAuthoritySnapshot(task.cwd);
        const completedSnapshot: BgTaskSnapshot = { ...snapshot(task), status: 'completed' };
        await this.writeMetadataSnapshot(task, completedSnapshot);
        const attestation = await buildPiTaskAttestation({
          task: completedSnapshot,
          paths,
          sessionDir: dirNameFromDisplay(paths.outputPath),
          argv,
          cwdRealpath,
          repoRootRealpath,
          startAuthority,
          finishAuthority,
          parsedEvents: parsed,
          auth,
          prompt: promptBytes,
          reportAbsPath,
        });
        await writeJsonAtomic(paths.attestationAbsPath, attestation);
      } else {
        await this.writeMetadataSnapshot(task, { ...snapshot(task), status: finalStatus });
      }
    } catch (attestationError) {
      finalStatus = 'failed';
      task.error =
        attestationError instanceof Error ? attestationError.message : String(attestationError);
      await this.writeMetadataSnapshot(task, { ...snapshot(task), status: 'failed' }).catch(
        (metadataError: unknown) => {
          this.logger.error(
            `[background-tasks] failed to write failed attested metadata for ${task.id}:`,
            metadataError,
          );
        },
      );
    }

    task.status = finalStatus;
    for (const waiter of task.waiters.splice(0)) waiter();
    this.onChange();
    this.publishTerminal(task);
    this.pruneOldTasks();
  }

  resolveTask(idOrPrefix: string): BgTask {
    const id = idOrPrefix.trim();
    if (!id) throw new Error('Task ID is required');
    const exact = this.tasks.get(id);
    if (exact && (exact.ownerSession === undefined || exact.ownerSession === this.ownerSession)) return exact;
    const matches = [...this.tasks.values()].filter((task) => task.id.startsWith(id) && (task.ownerSession === undefined || task.ownerSession === this.ownerSession));
    const onlyMatch = matches[0];
    if (matches.length === 1 && onlyMatch) return onlyMatch;
    if (matches.length > 1)
      throw new Error(
        `Ambiguous task ID prefix "${id}": ${matches.map((task) => task.id).join(', ')}`,
      );
    throw new Error(`Unknown background task ID: ${id}`);
  }

  async stopTask(task: BgTask, kind: KillKind, reason?: string): Promise<BgTask> {
    if (this.tasks.get(task.id) !== task || (task.ownerSession !== undefined && task.ownerSession !== this.ownerSession)) throw new Error('Background task owner mismatch');
    if (task.status !== 'running') {
      throw new Error(`Task ${task.id} is ${task.status}, not running`);
    }
    if (this.durableTasks.has(task)) {
      if (kind === 'shutdown') return task;
      let record = await (this.taskClients.get(task) ?? this.durableClient).cancel(task.id, task.ownerSession);
      const deadline = Date.now() + 10000;
      while (record.status === 'running' && Date.now() < deadline) {
        await new Promise<void>(resolve => setTimeout(resolve, 100));
        const refreshed = await (this.taskClients.get(task) ?? this.durableClient).get(task.id, task.ownerSession);
        if (!refreshed) throw new Error('Legacy task admission is unavailable');
        record = refreshed;
      }
      this.applyDurableRecord(task, record);
      if (record.status !== 'killed')
        throw new Error(task.error ?? 'Cancellation did not produce a verified terminal result');
      return task;
    }
    task.killKind = kind;
    if (reason) task.error = reason;
    this.requestKill(task, 'SIGTERM');
    const stopWaitMs = task.managedStopWaitMs ?? this.stopWaitMs;
    const stopped =
      this.platform === 'win32' && task.managedCancel === undefined
        ? await this.waitForEndOrWindowsForceFailure(task, stopWaitMs)
        : await this.waitForEnd(task, stopWaitMs);
    const forceFailure = this.windowsKillStates.get(task)?.forceFailure;
    if (forceFailure !== undefined) throw forceFailure;
    if (task.execution?.kind === 'external' && snapshot(task).status === 'failed') {
      throw new Error(task.error ?? 'Remote outcome unknown');
    }
    if (!stopped) {
      if (task.execution?.kind === 'external') {
        await this.finalizeTask(task, 'failed', null, undefined, 'Remote outcome unknown: cancellation deadline exceeded');
      }
      if (task.finalized && task.status === 'running') await this.waitForEnd(task, 10000);
      throw new Error(task.execution?.kind === 'external' ? (task.error ?? 'Remote outcome unknown') : `Task ${task.id} did not exit within ${formatDuration(stopWaitMs)} after cancellation`);
    }
    return task;
  }

  async stopAllRunning(
    kind: KillKind,
    reason?: string,
  ): Promise<{ stopped: number; failures: string[] }> {
    const running = this.allTasks().filter((task) => task.status === 'running');
    const failures: string[] = [];
    let stopped = 0;
    await Promise.all(
      running.map(async (task) => {
        try {
          await this.stopTask(task, kind, reason);
          stopped++;
        } catch (error) {
          failures.push(
            `${taskDisplayName(task)} (${task.id}): ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }),
    );
    return { stopped, failures };
  }

  async getTaskLogs(
    task: BgTask,
    maxBytes: number,
    tail: boolean,
    sourceId?: string,
  ): Promise<{ text: string; details: BgLogsDetails }> {
    if (sourceId === undefined && task.status === 'running' && task.sources?.some(source => source.id === 'tail')) {
      const notice = '[background task notice: output truncated; process kept running; live output tail]\n';
      const result = await this.getTaskLogs(task, Math.max(1, maxBytes - Buffer.byteLength(notice)), true, 'tail');
      return {...result, text: Buffer.from(notice + result.text).subarray(0, maxBytes).toString('utf8')};
    }
    let selected = sourceId === undefined ? task.sources?.find(source => source.kind === 'digest') : task.sources?.find(source => source.id === sourceId);
    if (!selected && task.slurm && task.slurm.kind !== 'resource_session' && sourceId && /^array-\d+-(stdout|stderr)$/.test(sourceId)) selected = {id: sourceId, label: sourceId, kind: 'file', location: 'remote', path: `Slurm ${task.slurm.jobId} ${sourceId}`};
    if (sourceId !== undefined && !selected) throw new Error('Unregistered log source');
    if (selected && selected.kind !== 'digest') {
      if (!this.durableTasks.has(task) && selected.location === 'local') {
        const read = await boundedRead(selected.path, maxBytes, tail);
        return {text: read.content, details: {task: snapshot(task), path: selected.path, bytesRead: read.bytesRead, truncated: read.truncated, tail}};
      }
      const api = this.taskClients.get(task)?.api ?? this.durableClient;
      const limit = Math.min(49152, Math.max(1, maxBytes));
      try {
        const first = await api.logs(task.id, 0, 1, task.ownerSession, selected.id);
        const offset = tail ? Math.max(0, first.size - limit) : 0;
        const response = await api.logs(task.id, offset, limit, task.ownerSession, selected.id);
        const bytes = Buffer.from(response.data, 'base64');
        if (bytes.toString('base64') !== response.data || bytes.length > limit || response.nextOffset !== offset + bytes.length) throw new Error('Invalid source range response');
        return {text: `${bytes.toString('utf8')}\n[Source ${selected.label}; bytes ${offset}..${response.nextOffset} of ${response.size}; fetched ${new Date().toISOString()}; full file: ${selected.path}]`,
          details: {task: snapshot(task), path: selected.path, bytesRead: bytes.length, truncated: bytes.length < response.size, tail}};
      } catch (error) {
        if (!selected.mirrorPath) throw error;
        const cached = await boundedRead(selected.mirrorPath, limit, tail);
        return {text: `${cached.content}\n[Offline mirror cached as of ${new Date(selected.cachedAt ?? 0).toISOString()}; refresh failed: ${String(error)}]`,
          details: {task: snapshot(task), path: selected.path, bytesRead: cached.bytesRead, truncated: true, tail}};
      }
    }
    if (!existsSync(task.outputAbsPath)) {
      throw new Error(`Output file does not exist for ${task.id}: ${task.outputPath}`);
    }
    const read = await boundedRead(task.outputAbsPath, maxBytes, tail);
    const direction = tail ? 'tail' : 'head';
    let text = read.content.length > 0 ? read.content : '(no output yet)';
    if (this.durableTasks.has(task) && task.error) {
      const label = task.error.startsWith('output truncated:') ? 'background task notice' : task.error.startsWith('Timed out') ? 'background task timeout' : 'background task error';
      text += `\n\n[${label}: ${task.error}]`;
    }
    if (read.truncated) {
      const omitted = read.totalBytes - read.bytesRead;
      const notice = `\n\n[Showing ${direction} ${formatSize(read.bytesRead)} of ${formatSize(read.totalBytes)}; ${formatSize(omitted)} omitted. Full output: ${task.outputPath}]`;
      text = tail ? `${notice}\n\n${text}` : `${text}${notice}`;
    } else {
      text += `\n\n[Full output: ${task.outputPath}]`;
    }
    return {
      text,
      details: {
        task: snapshot(task),
        path: task.outputPath,
        bytesRead: read.bytesRead,
        truncated: read.truncated,
        tail,
      },
    };
  }

  private async writeMetadata(task: BgTask): Promise<void> {
    await this.writeMetadataSnapshot(task, snapshot(task));
  }

  private async writeMetadataSnapshot(task: BgTask, value: BgTaskSnapshot): Promise<void> {
    if (this.durableTasks.has(task) && task.execution?.kind !== 'external') return;
    const write = async () => {
      await writeJsonAtomic(task.metadataAbsPath, value);
    };
    const previous = task.metadataWriteChain ?? Promise.resolve();
    const next = previous.then(write, write);
    task.metadataWriteChain = next.catch(() => undefined);
    await next;
  }

  private ingestTelemetry(task: BgTask, text: string): void {
    if (!text) return;
    const telemetryText = `${task.contextUsageBuffer ?? ''}${text}`;
    let latestContext = task.contextUsage;
    let latestTokens = task.tokenUsage;
    let latestTools = task.toolUsage;
    let latestModel = task.model;
    for (const line of telemetryText.split(/\r?\n/)) {
      if (!line.includes('background-task-')) continue;
      const trimmed = line.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed = parseJsonText(trimmed);
          if (!isJsonObject(parsed)) continue;
          const payload: TelemetryControlPayload = parsed;
          if (payload.type === 'background-task-context-usage') {
            latestContext = normalizeContextUsage(payload) ?? latestContext;
          } else if (payload.type === 'background-task-telemetry') {
            latestContext = normalizeContextUsage(payload.contextUsage) ?? latestContext;
            latestTokens = normalizeTokenUsage(payload.tokenUsage) ?? latestTokens;
            latestTools = normalizeToolUsage(payload.toolUsage) ?? latestTools;
            latestModel = normalizeModel(payload.model) ?? latestModel;
          }
        } catch {
          // Ignore malformed optional telemetry; task output remains authoritative for debugging.
        }
      }
    }
    const xmlMatches = telemetryText.matchAll(
      /<background-task-context-usage>[\s\S]*?<\/background-task-context-usage>/gi,
    );
    for (const match of xmlMatches) latestContext = parseContextUsageXml(match[0]) ?? latestContext;

    const lastNewline = Math.max(telemetryText.lastIndexOf('\n'), telemetryText.lastIndexOf('\r'));
    let retained = lastNewline >= 0 ? telemetryText.slice(lastNewline + 1) : telemetryText;
    const lastXmlOpen = telemetryText.toLowerCase().lastIndexOf('<background-task-context-usage');
    const lastXmlClose = telemetryText
      .toLowerCase()
      .lastIndexOf('</background-task-context-usage>');
    if (lastXmlOpen > lastXmlClose) retained = telemetryText.slice(lastXmlOpen);
    task.contextUsageBuffer = retained.slice(-TELEMETRY_BUFFER_CHARS);

    this.commitTelemetry(task, {
      context: latestContext,
      tokens: latestTokens,
      tools: latestTools,
      model: latestModel,
    });
  }

  /** Apply the latest parsed telemetry to a task, persisting metadata and notifying the UI only on change. */
  private commitTelemetry(task: BgTask, next: TelemetryDelta): void {
    const before = JSON.stringify({
      contextUsage: task.contextUsage,
      tokenUsage: task.tokenUsage,
      toolUsage: task.toolUsage,
      model: task.model,
    });
    if (next.context !== undefined) task.contextUsage = next.context;
    if (next.tokens !== undefined) task.tokenUsage = next.tokens;
    if (next.tools !== undefined) task.toolUsage = next.tools;
    if (next.model !== undefined) task.model = next.model;
    const after = JSON.stringify({
      contextUsage: task.contextUsage,
      tokenUsage: task.tokenUsage,
      toolUsage: task.toolUsage,
      model: task.model,
    });
    if (before !== after) {
      this.onChange();
      void this.writeMetadata(task).catch((error: unknown) => {
        this.logger.error(
          `[background-tasks] failed to write telemetry metadata for ${task.id}:`,
          error,
        );
      });
    }
  }

  private readonly outputCaptures = new WeakMap<BgTask, ReturnType<typeof createOutputCapture>>();

  private writeToStream(task: BgTask, buffer: Buffer): void {
    if (!task.stream || task.stream.destroyed || !buffer.length) return;
    let capture = this.outputCaptures.get(task);
    if (!capture) {
      capture = createOutputCapture(this.maxOutputBytes, task.outputAbsPath + '.tail', data => {
        task.stream?.write(data);
        task.bytesWritten += data.length;
      });
      this.outputCaptures.set(task, capture);
    }
    capture.output(buffer);
    if (capture.truncated) {
      task.capExceeded = true;
      task.sources = [...(task.sources ?? []).filter(source => source.id !== 'tail'),
        {id: 'tail', label: 'output tail', kind: 'file', location: 'local', path: task.outputAbsPath + '.tail'}];
    }
  }

  /** Persist an internally generated notice (spawn/timeout/cap diagnostics) verbatim. */
  private writeNotice(task: BgTask, text: string): void {
    if (!text) return;
    this.writeToStream(task, Buffer.from(text, 'utf8'));
  }

  private appendChildOutput(
    task: BgTask,
    data: Buffer | string,
    source: 'stdout' | 'stderr',
  ): void {
    if (!task.stream || task.stream.destroyed) return;
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    if (buffer.length === 0) return;
    if (task.telemetryWrapped) {
      // Wrapped Pi agents stream control lines on stdout (telemetry + activity); child
      // stderr is raw diagnostics and is always passed through to the transcript verbatim.
      if (source === 'stdout') this.processAgentStdout(task, buffer.toString('utf8'));
      else this.writeToStream(task, buffer);
      return;
    }
    this.ingestTelemetry(task, buffer.toString('utf8'));
    this.writeToStream(task, buffer);
  }

  /** Reconstruct wrapped-agent stdout into whole control lines, routing telemetry to metrics and activity to the transcript. */
  private processAgentStdout(task: BgTask, text: string): void {
    const buffered = `${task.agentStdoutBuffer ?? ''}${text}`;
    const lastNewline = buffered.lastIndexOf('\n');
    task.agentStdoutBuffer = lastNewline >= 0 ? buffered.slice(lastNewline + 1) : buffered;
    if (lastNewline < 0) return;
    const latest: TelemetryDelta = {};
    for (const line of buffered.slice(0, lastNewline).split('\n'))
      this.consumeAgentLine(task, line, latest);
    this.commitTelemetry(task, latest);
  }

  /** Flush a trailing partial wrapped-agent line on finalize so the last transcript fragment is never lost. */
  private flushAgentStdout(task: BgTask): void {
    const remainder = task.agentStdoutBuffer;
    if (!remainder) return;
    task.agentStdoutBuffer = '';
    const latest: TelemetryDelta = {};
    this.consumeAgentLine(task, remainder, latest);
    this.commitTelemetry(task, latest);
  }

  private consumeAgentLine(task: BgTask, rawLine: string, latest: TelemetryDelta): void {
    const line = rawLine.replace(/\r$/, '');
    const trimmed = line.trim();
    if (!trimmed) return;
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
      this.writeNotice(task, `${line}\n`);
      return;
    }
    let parsed: unknown;
    try {
      parsed = parseJsonText(trimmed);
    } catch {
      this.writeNotice(task, `${line}\n`);
      return;
    }
    if (!isJsonObject(parsed)) {
      this.writeNotice(task, `${line}\n`);
      return;
    }
    const record: TelemetryControlPayload = parsed;
    const type = record.type;
    if (type === 'background-task-context-usage') {
      const context = normalizeContextUsage(record);
      if (context) latest.context = context;
      return;
    }
    if (type === 'background-task-telemetry') {
      const context = normalizeContextUsage(record.contextUsage);
      if (context) latest.context = context;
      const tokens = normalizeTokenUsage(record.tokenUsage);
      if (tokens) latest.tokens = tokens;
      const tools = normalizeToolUsage(record.toolUsage);
      if (tools) latest.tools = tools;
      const model = normalizeModel(record.model);
      if (model) latest.model = model;
      return;
    }
    const activity = parseAgentActivity(parsed);
    if (activity) {
      const formatted = formatAgentActivityLine(activity);
      if (formatted) this.writeNotice(task, `${formatted}\n`);
      return;
    }
    // Unknown JSON object: pass through to the transcript rather than silently dropping it.
    this.writeNotice(task, `${line}\n`);
  }

  private getWindowsKillState(task: BgTask): WindowsKillState {
    let state = this.windowsKillStates.get(task);
    if (state === undefined) {
      state = {};
      this.windowsKillStates.set(task, state);
    }
    return state;
  }

  private static errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private static appendTaskError(existing: string | undefined, next: string): string {
    if (existing === undefined || existing.length === 0) return next;
    if (existing.includes(next)) return existing;
    return `${existing}; ${next}`;
  }

  private static describeTaskkillOutcome(outcome: TaskkillOutcome): string {
    const exitCode = outcome.exitCode === null ? 'null' : String(outcome.exitCode);
    const signal = outcome.signal === null ? 'null' : outcome.signal;
    const stdout = outcome.stdout.length > 0 ? ` stdout=${JSON.stringify(outcome.stdout)}` : '';
    const stderr = outcome.stderr.length > 0 ? ` stderr=${JSON.stringify(outcome.stderr)}` : '';
    const stdoutTruncated = outcome.stdoutTruncated ? ' stdout_truncated=true' : '';
    const stderrTruncated = outcome.stderrTruncated ? ' stderr_truncated=true' : '';
    return `exit=${exitCode} signal=${signal}${stdout}${stderr}${stdoutTruncated}${stderrTruncated}`;
  }

  private isWindowsTaskkillTerminalRace(task: BgTask): boolean {
    return task.status !== 'running' || task.finalized === true;
  }

  private clearKillEscalationTimer(task: BgTask): void {
    if (task.killEscalationTimer !== undefined) {
      clearTimeout(task.killEscalationTimer);
      task.killEscalationTimer = undefined;
    }
  }

  private recordWindowsTaskkillNotice(task: BgTask, message: string): void {
    this.writeNotice(task, `\n[background task Windows termination: ${message}]\n`);
  }

  private recordWindowsSoftFailure(task: BgTask, pid: number, detail: string): void {
    const message =
      `Windows taskkill /T logical termination request failed for task ${task.id} pid ${String(pid)}: ` +
      `${detail}; force escalation remains scheduled`;
    task.error = BackgroundTaskRegistry.appendTaskError(task.error, message);
    this.recordWindowsTaskkillNotice(task, message);
    this.onChange();
    void this.writeMetadata(task).catch((metadataError: unknown) => {
      this.logger.error(
        `[background-tasks] failed to write Windows taskkill soft-failure metadata for ${task.id}:`,
        metadataError,
      );
    });
  }

  private makeWindowsForceFailure(task: BgTask, pid: number, detail: string): Error {
    return new Error(
      `Windows taskkill /T /F force termination failed for task ${task.id} pid ${String(pid)}: ${detail}. Descendant processes may have leaked.`,
    );
  }

  private recordWindowsForceFailure(task: BgTask, error: Error): void {
    const state = this.getWindowsKillState(task);
    state.forceFailure = error;
    task.error = BackgroundTaskRegistry.appendTaskError(task.error, error.message);
    this.recordWindowsTaskkillNotice(task, error.message);
    this.onChange();
    void this.writeMetadata(task).catch((metadataError: unknown) => {
      this.logger.error(
        `[background-tasks] failed to write Windows taskkill force-failure metadata for ${task.id}:`,
        metadataError,
      );
    });
    const listeners = state.forceFailureListeners;
    if (listeners !== undefined) {
      delete state.forceFailureListeners;
      for (const listener of listeners) listener(error);
    }
  }

  private evaluateWindowsTaskkillOutcome(
    task: BgTask,
    pid: number,
    phase: WindowsKillPhase,
    outcome: TaskkillOutcome,
  ): Error | undefined {
    if (outcome.exitCode === 0) return undefined;
    const detail = BackgroundTaskRegistry.describeTaskkillOutcome(outcome);
    if (outcome.exitCode === 128) {
      this.recordWindowsTaskkillNotice(
        task,
        `taskkill ${phase} reported process not found for pid ${String(pid)} (${detail}); treating as an already-exited race`,
      );
      return undefined;
    }
    if (this.isWindowsTaskkillTerminalRace(task)) {
      this.recordWindowsTaskkillNotice(
        task,
        `taskkill ${phase} finished after the task became terminal for pid ${String(pid)} (${detail}); treating as a terminal race`,
      );
      return undefined;
    }
    if (phase === 'terminate') {
      this.recordWindowsSoftFailure(task, pid, detail);
      return undefined;
    }
    return this.makeWindowsForceFailure(task, pid, detail);
  }

  private handleWindowsSoftException(
    task: BgTask,
    pid: number,
    error: unknown,
    state: WindowsKillState,
  ): void {
    const message = BackgroundTaskRegistry.errorMessage(error);
    if (state.forcePromise !== undefined || this.isWindowsTaskkillTerminalRace(task)) return;
    this.recordWindowsSoftFailure(task, pid, message);
  }

  private startWindowsSoftKill(task: BgTask, pid: number): Promise<void> {
    const state = this.getWindowsKillState(task);
    if (state.softPromise !== undefined) return state.softPromise;
    const controller = new AbortController();
    state.softController = controller;

    let launched: Promise<TaskkillOutcome>;
    try {
      launched = this.killTree(pid, 'terminate', controller.signal);
    } catch (error) {
      delete state.softController;
      throw new Error(
        `Could not kill task ${task.id}: Windows taskkill /T failed to start: ${BackgroundTaskRegistry.errorMessage(error)}`,
      );
    }

    const promise = launched
      .then((outcome) => {
        if (state.forcePromise !== undefined || this.isWindowsTaskkillTerminalRace(task)) return;
        const failure = this.evaluateWindowsTaskkillOutcome(task, pid, 'terminate', outcome);
        if (failure !== undefined) throw failure;
      })
      .catch((error: unknown) => {
        this.handleWindowsSoftException(task, pid, error, state);
      })
      .finally(() => {
        if (state.softController === controller) delete state.softController;
      });
    state.softPromise = promise;
    return promise;
  }

  private startWindowsForceKill(task: BgTask, pid: number): Promise<void> {
    const state = this.getWindowsKillState(task);
    if (state.forcePromise !== undefined) return state.forcePromise;

    let resolveForce: (() => void) | undefined;
    let rejectForce: ((error: unknown) => void) | undefined;
    const forcePromise = new Promise<void>((resolve, reject) => {
      resolveForce = resolve;
      rejectForce = reject;
    });
    if (resolveForce === undefined || rejectForce === undefined) {
      throw new Error('Windows force termination promise could not be initialized');
    }
    const resolveForceReady = resolveForce;
    const rejectForceReady = rejectForce;
    state.forcePromise = forcePromise;
    void forcePromise.catch((error: unknown) => {
      this.logger.error(
        `[background-tasks] Windows force tree termination failed for ${task.id}:`,
        error,
      );
    });

    this.clearKillEscalationTimer(task);
    if (state.softController !== undefined && !state.softController.signal.aborted) {
      state.softController.abort();
    }

    let launched: Promise<TaskkillOutcome>;
    try {
      launched = this.killTree(pid, 'force');
    } catch (error) {
      const failure = this.makeWindowsForceFailure(
        task,
        pid,
        `helper failed to start: ${BackgroundTaskRegistry.errorMessage(error)}`,
      );
      delete state.forcePromise;
      this.recordWindowsForceFailure(task, failure);
      rejectForceReady(failure);
      throw failure;
    }

    launched.then(
      (outcome) => {
        const failure = this.evaluateWindowsTaskkillOutcome(task, pid, 'force', outcome);
        if (failure !== undefined) {
          this.recordWindowsForceFailure(task, failure);
          rejectForceReady(failure);
          return;
        }
        resolveForceReady();
      },
      (error: unknown) => {
        if (this.isWindowsTaskkillTerminalRace(task)) {
          this.recordWindowsTaskkillNotice(
            task,
            `taskkill force rejected after the task became terminal for pid ${String(pid)} (${BackgroundTaskRegistry.errorMessage(error)}); treating as a terminal race`,
          );
          resolveForceReady();
          return;
        }
        const failure = this.makeWindowsForceFailure(
          task,
          pid,
          BackgroundTaskRegistry.errorMessage(error),
        );
        this.recordWindowsForceFailure(task, failure);
        rejectForceReady(failure);
      },
    );

    return forcePromise;
  }

  private requestWindowsKill(task: BgTask, pid: number, signal: NodeJS.Signals): void {
    if (signal === 'SIGKILL') {
      this.startWindowsForceKill(task, pid);
      task.killSignalSent = true;
      return;
    }

    this.startWindowsSoftKill(task, pid);
    task.killSignalSent = true;
    if (task.killEscalationTimer !== undefined) return;
    task.killEscalationTimer = setTimeout(() => {
      task.killEscalationTimer = undefined;
      if (task.status !== 'running') return;
      try {
        this.requestKill(task, 'SIGKILL');
      } catch (error) {
        task.error = BackgroundTaskRegistry.appendTaskError(
          task.error,
          `SIGKILL failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        void this.writeMetadata(task).catch((metadataError: unknown) => {
          this.logger.error(
            `[background-tasks] failed to write metadata for ${task.id}:`,
            metadataError,
          );
        });
      }
    }, this.killGraceMs).unref();
  }

  private requestKill(task: BgTask, signal: NodeJS.Signals = 'SIGTERM'): void {
    if (task.status !== 'running') {
      throw new Error(`Task ${task.id} is ${task.status}, not running`);
    }
    if (task.execution?.kind === 'external') {
      if (task.killSignalSent || task.finalized) return;
      if (!task.child) return;
      task.killSignalSent = true;
      task.killEscalationTimer = setTimeout(() => {
        void this.finalizeTask(task, 'failed', null, undefined, 'Remote outcome unknown: cancellation deadline exceeded');
      }, 10000).unref();
      try { task.child.kill(signal); }
      catch (error) { void this.finalizeTask(task, 'failed', null, undefined, `Remote outcome unknown: ${BackgroundTaskRegistry.errorMessage(error)}`); }
      return;
    }
    if (task.managedCancel !== undefined) {
      if (task.managedCancelRequested) return;
      task.managedCancelRequested = true;
      try {
        task.managedCancel();
      } catch (error) {
        throw new Error(
          `Could not cancel managed task ${task.id}: ${BackgroundTaskRegistry.errorMessage(error)}`,
        );
      }
      task.killSignalSent = true;
      return;
    }
    if (!task.child) {
      throw new Error(`Task ${task.id} has no child process handle`);
    }
    if (!task.pid) {
      throw new Error(`Task ${task.id} has no process id`);
    }
    if (task.killSignalSent && signal === 'SIGTERM') return;

    if (this.platform === 'win32') {
      this.requestWindowsKill(task, task.pid, signal);
      return;
    }

    const errors: string[] = [];
    let killed = false;

    try {
      this.killProcess(-task.pid, signal);
      killed = true;
    } catch (error) {
      errors.push(
        `process group kill failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!killed) {
      try {
        task.child.kill(signal);
        killed = true;
      } catch (error) {
        errors.push(`child kill failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (!killed) {
      throw new Error(`Could not kill task ${task.id}: ${errors.join('; ')}`);
    }

    task.killSignalSent = true;
    // SIGKILL is the terminal escalation; it must never schedule a further one.
    if (signal === 'SIGKILL') return;
    // Only one escalation timer may be outstanding. Concurrent stop requests
    // previously each scheduled their own, producing duplicate SIGKILLs.
    if (task.killEscalationTimer !== undefined) return;
    task.killEscalationTimer = setTimeout(() => {
      task.killEscalationTimer = undefined;
      if (task.status !== 'running') return;
      try {
        this.requestKill(task, 'SIGKILL');
      } catch (error) {
        task.error = `SIGKILL failed: ${error instanceof Error ? error.message : String(error)}`;
        void this.writeMetadata(task).catch((metadataError: unknown) => {
          this.logger.error(
            `[background-tasks] failed to write metadata for ${task.id}:`,
            metadataError,
          );
        });
      }
    }, this.killGraceMs).unref();
  }

  private waitForEnd(task: BgTask, timeoutMs: number): Promise<boolean> {
    if (task.status !== 'running') return Promise.resolve(true);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        const idx = task.waiters.indexOf(done);
        if (idx >= 0) task.waiters.splice(idx, 1);
        resolve(false);
      }, timeoutMs);
      const done = () => {
        clearTimeout(timeout);
        resolve(true);
      };
      task.waiters.push(done);
    });
  }

  private waitForEndOrWindowsForceFailure(task: BgTask, timeoutMs: number): Promise<boolean> {
    const state = this.getWindowsKillState(task);
    if (state.forceFailure !== undefined) return Promise.reject(state.forceFailure);
    if (task.status !== 'running') return Promise.resolve(true);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        const waiterIndex = task.waiters.indexOf(done);
        if (waiterIndex >= 0) task.waiters.splice(waiterIndex, 1);
        const listeners = state.forceFailureListeners;
        if (listeners !== undefined) {
          const listenerIndex = listeners.indexOf(failed);
          if (listenerIndex >= 0) listeners.splice(listenerIndex, 1);
          if (listeners.length === 0) delete state.forceFailureListeners;
        }
      };
      const timeout = setTimeout(() => {
        cleanup();
        resolve(false);
      }, timeoutMs);
      const done = () => {
        cleanup();
        resolve(true);
      };
      const failed = (error: Error) => {
        cleanup();
        reject(error);
      };
      task.waiters.push(done);
      if (state.forceFailureListeners === undefined) state.forceFailureListeners = [];
      state.forceFailureListeners.push(failed);
    });
  }

  private async awaitWindowsForceBeforeTerminal(task: BgTask): Promise<Error | undefined> {
    const state = this.windowsKillStates.get(task);
    if (state === undefined) return undefined;
    const forcePromise = state.forcePromise;
    if (forcePromise === undefined) return state.forceFailure;
    try {
      await forcePromise;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
    return state.forceFailure;
  }

  private publishTerminal(task: BgTask): void {
    if (this.tasks.get(task.id) !== task) return;
    if (this.restoredDurable.has(task) || !this.deliveryReady.has(task) || !this.hostBound || task.terminalPublished || task.terminalPublishInFlight) return;
    task.terminalPublishInFlight = true;
    if (task.terminalPublicationGate === undefined) {
      this.tryPublishTerminalNow(task);
      return;
    }
    void this.publishTerminalWhenReady(task);
  }

  private async publishTerminalWhenReady(task: BgTask): Promise<void> {
    try {
      await task.terminalPublicationGate;
    } catch (error) {
      this.handleTerminalPublishFailure(task, error);
      return;
    }
    this.tryPublishTerminalNow(task);
  }

  private tryPublishTerminalNow(task: BgTask): void {
    if (this.tasks.get(task.id) !== task) return;
    try {
      if (this.restoredDurable.has(task) || !this.hostBound || task.terminalPublished) return;
      this.publishTerminalSnapshot(snapshot(task));
      task.terminalPublished = true;
      if (task.terminalPublishRetryHandle) {
        clearTimeout(task.terminalPublishRetryHandle);
        task.terminalPublishRetryHandle = undefined;
      }
    } catch (error) {
      this.handleTerminalPublishFailure(task, error);
      return;
    } finally {
      task.terminalPublishInFlight = false;
    }
  }

  private handleTerminalPublishFailure(task: BgTask, error: unknown): void {
    if (this.tasks.get(task.id) !== task) return;
    this.logger.error(`[background-tasks] terminal publication failed for ${task.id}:`, error);
    task.terminalPublishInFlight = false;
    if (!task.terminalPublished && task.terminalPublishRetryHandle === undefined) {
      task.terminalPublishRetryHandle = setTimeout(() => {
        task.terminalPublishRetryHandle = undefined;
        this.publishTerminal(task);
      }, 100);
      task.terminalPublishRetryHandle.unref();
    }
  }

  private notifyCompletion(task: BgTask): void {
    if (this.tasks.get(task.id) !== task) return;
    if (!this.deliveryReady.has(task) || !this.hostBound || !task.notifyOnCompletion || task.notified || this.shuttingDown || this.notificationReserved) return;
    this.scheduleDurablePoll();
    const acknowledge = () => {
      task.notified = true;
      this.notificationRetries.delete(task);
      void this.writeMetadata(task).catch(error => this.logger.error('Notification acknowledgement metadata failed', error));
    };
    const previous = this.notificationRetries.get(task);
    const retry = (error?: unknown) => {
      const attempts = Math.min((previous?.attempts ?? 0) + 1, 5);
      const message = error === undefined ? undefined : String(error).replace(/[\r\n]+/gu, ' ').slice(0, 512);
      this.notificationRetries.set(task, { attempts, nextRetry: this.now() + Math.min(2000 * 2 ** (attempts - 1), 30000), ...(message === undefined ? {} : { error: message }) });
      if (message !== undefined && message !== previous?.error) this.logger.error(`Background notification failed for ${task.id}: ${message}`);
    };
    this.notificationReserved = true;
    try {
      const state = this.getCompletionDeliveryState?.(snapshot(task));
      if (state === 'delivered') { acknowledge(); return; }
      if (state === 'pending') return;
      if ((previous?.nextRetry ?? 0) > this.now() || (this.getCompletionDeliveryState && this.nextNotificationAttempt > this.now())) return;
    } catch (error) { retry(error); return; }
    finally { this.notificationReserved = false; }
    this.notificationReserved = true;
    if (this.getCompletionDeliveryState) this.nextNotificationAttempt = this.now() + 1000;
    const exit =
      task.exitCode === undefined ? '' : `\n  <exit-code>${String(task.exitCode)}</exit-code>`;
    const truncation = this.outputCaptures.get(task)?.diagnostic;
    const error = task.error ? `\n  <${task.error.startsWith('output truncated:') ? 'diagnostic' : 'error'}>${escapeXml(task.error)}</${task.error.startsWith('output truncated:') ? 'diagnostic' : 'error'}>` : '';
    const outputNotice = truncation ? `\n  <diagnostic>${escapeXml(truncation)}</diagnostic>` : '';
    const taskName = taskDisplayName(task);
    const guidance = 'Terminal state and output metadata are durable. Do not call bg_status to reconfirm; use bg_logs only if output is needed.';
    const content = [
      '<background-task-notification>',
      `  <task-id>${task.id}</task-id>`,
      `  <task-name>${escapeXml(taskName)}</task-name>`,
      `  <status>${task.status}</status>`,
      exit,
      error,
      outputNotice,
      `  <output-file>${escapeXml(task.outputPath)}</output-file>`,
      `  <summary>${escapeXml(`Background task ${JSON.stringify(taskName)} ${task.status}`)}</summary>`,
      `  <guidance>${escapeXml(guidance)}</guidance>`,
      '</background-task-notification>',
    ]
      .filter(Boolean)
      .join('\n');

    try {
      this.sendCompletionNotification(
        {
          customType: 'background-task-notification',
          content,
          display: true,
          details: snapshot(task),
        },
        { deliverAs: 'followUp', triggerTurn: task.triggerOnCompletion },
      );
      if (!this.getCompletionDeliveryState || this.getCompletionDeliveryState(snapshot(task)) === 'delivered') acknowledge();
      else retry();
    } catch (error) {
      retry(error);
    } finally {
      this.notificationReserved = false;
    }
  }

  private async finalizeTask(
    task: BgTask,
    status: TaskStatus,
    exitCode: number | null,
    signal?: string | null,
    error?: string,
  ): Promise<void> {
    if (task.finalized) return;
    task.finalized = true;
    if (task.timeoutHandle) clearTimeout(task.timeoutHandle);
    if (task.killEscalationTimer !== undefined) {
      clearTimeout(task.killEscalationTimer);
      task.killEscalationTimer = undefined;
    }
    let finalStatus = status;
    let finalError = error;
    const forceFailure = await this.awaitWindowsForceBeforeTerminal(task);
    if (forceFailure !== undefined) {
      finalStatus = 'failed';
      finalError = BackgroundTaskRegistry.appendTaskError(finalError, forceFailure.message);
    }
    task.exitCode = exitCode;
    task.signal = signal ?? null;

    if (task.execution?.kind === 'external') {
      let cleanupTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.resolve(task.child?.dispose?.()),
          new Promise<never>((_, reject) => {
            cleanupTimer = setTimeout(() => reject(new Error('cleanup deadline exceeded')), 1000);
          }),
        ]);
      }
      catch (cleanupError) {
        finalStatus = 'failed';
        finalError = `Remote outcome unknown: backend cleanup failed: ${BackgroundTaskRegistry.errorMessage(cleanupError)}`;
      } finally {
        if (cleanupTimer) clearTimeout(cleanupTimer);
      }
    }
    // Keep status="running" until the final wrapped-agent fragment has been
    // consumed and the output plus terminal metadata are durable. Publishing a
    // terminal state earlier lets bg_status observe the previous assistant
    // turn's context snapshot and recreates the same false-completion race the
    // attested producer is required to prevent.
    try {
      if (task.telemetryWrapped) {
        // Child-process close can be observed before the wrapper stdout listener has
        // committed its last parsed telemetry batch. Wait for a short quiet window,
        // then flush the trailing partial line, so completed status never races
        // ahead of the final assistant-turn context/token/tool snapshot.
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        this.flushAgentStdout(task);
      }
      this.outputCaptures.get(task)?.finish();
      if (task.stream && !task.stream.destroyed) await closeAndFsyncOutputStream(task.stream);
    } catch (finalizeError) {
      finalStatus = 'failed';
      const message =
        finalizeError instanceof Error ? finalizeError.message : String(finalizeError);
      finalError = finalError
        ? `${finalError}; final output durability failed: ${message}`
        : `Final output durability failed: ${message}`;
    }

    task.endTime = this.now();
    if (finalError) task.error = finalError;
    let metadataDurable = false;
    try {
      await this.writeMetadataSnapshot(task, { ...snapshot(task), status: finalStatus });
      task.status = finalStatus;
      metadataDurable = true;
    } catch (metadataError) {
      finalStatus = 'failed';
      task.status = 'failed';
      task.error = `${finalError ? `${finalError}; ` : ''}Terminal metadata write failed: ${metadataError instanceof Error ? metadataError.message : String(metadataError)}`;
      this.logger.error(
        `[background-tasks] failed to write metadata for ${task.id}:`,
        metadataError,
      );
      await this.writeMetadata(task).then(() => {
        metadataDurable = true;
      }).catch((retryError: unknown) => {
        this.logger.error(
          `[background-tasks] failed to write failed terminal metadata for ${task.id}:`,
          retryError,
        );
      });
    }

    for (const waiter of task.waiters.splice(0)) waiter();
    this.onChange();
    let deliveryGateReady = true;
    if (task.terminalPublicationGate !== undefined) {
      try {
        await task.terminalPublicationGate;
      } catch (error) {
        deliveryGateReady = false;
        this.logger.error(
          `[background-tasks] completion delivery gate failed for ${task.id}:`,
          error,
        );
      }
    }
    if (deliveryGateReady && metadataDurable) {
      this.deliveryReady.add(task);
      this.publishTerminal(task);
      try {
        this.notifyCompletion(task);
      } catch (notificationError) {
        this.logger.error(
          `[background-tasks] notification failed for ${task.id}:`,
          notificationError,
        );
      }
    }
    try {
      await this.writeMetadata(task);
    } catch (metadataError) {
      this.logger.error(
        `[background-tasks] failed to update notification metadata for ${task.id}:`,
        metadataError,
      );
    }
    this.pruneOldTasks();
  }

  private restoreTerminalTask(
    value: unknown,
    id: string,
    dir: RuntimeDir,
    ctx: BackgroundTaskContext,
  ): BgTask | undefined {
    if (!isJsonObject(value)) throw new Error('task metadata must be an object');
    if (isJsonObject(value['execution']) && value['execution']['kind'] === 'external') {
      throw new Error('external task metadata requires a live registry handoff');
    }
    const status = value['status'];
    if (status === 'running') {
      throw new Error('running task metadata cannot be restored without live process ownership');
    }
    if (status !== 'completed' && status !== 'failed' && status !== 'killed') {
      throw new Error('task metadata has an invalid terminal status');
    }
    const requireString = (key: string): string => {
      const field = value[key];
      if (typeof field !== 'string') throw new Error(`task metadata ${key} must be a string`);
      return field;
    };
    const requireNumber = (key: string): number => {
      const field = value[key];
      if (typeof field !== 'number' || !Number.isFinite(field)) {
        throw new Error(`task metadata ${key} must be a finite number`);
      }
      return field;
    };
    const requireBoolean = (key: string): boolean => {
      const field = value[key];
      if (typeof field !== 'boolean') throw new Error(`task metadata ${key} must be boolean`);
      return field;
    };
    if (requireString('id') !== id) throw new Error('task metadata id does not match filename');
    // Legacy typed workflow records cannot be safely restored as shell tasks.
    if (value['delegate'] !== undefined || value['fusion'] !== undefined) {
      throw new Error('typed task metadata requires a live registry handoff');
    }
    const expectedOutputPath = join(dir.display, `${id}.output`);
    const outputPath = requireString('outputPath');
    if (normalize(outputPath) !== normalize(expectedOutputPath)) {
      throw new Error('task metadata outputPath is outside its runtime directory');
    }
    const taskCwd = requireString('cwd');
    if (resolve(taskCwd) !== resolve(ctx.cwd)) {
      throw new Error('task metadata cwd does not match the active project');
    }
    const bytesWritten = requireNumber('bytesWritten');
    if (bytesWritten < 0) throw new Error('task metadata bytesWritten must be non-negative');
    const startTime = requireNumber('startTime');
    const nameValue = value['name'];
    if (nameValue !== undefined && typeof nameValue !== 'string') {
      throw new Error('task metadata name must be a string when present');
    }
    const command = requireString('command');
    const task: BgTask = {
      id,
      name: normalizeTaskName(nameValue) ?? deriveTaskNameFromCommand(command),
      command,
      status,
      outputPath,
      outputAbsPath: join(dir.abs, `${id}.output`),
      metadataAbsPath: join(dir.abs, `${id}.json`),
      cwd: taskCwd,
      startTime,
      bytesWritten,
      isAgent: requireBoolean('isAgent'),
      notified: requireBoolean('notified'),
      notifyOnCompletion: requireBoolean('notifyOnCompletion'),
      triggerOnCompletion: requireBoolean('triggerOnCompletion'),
      waiters: [],
    };
    const assignString = (key: 'description' | 'error' | 'model' | 'telemetryUnavailableReason' | 'attestationPath'): void => {
      const field = value[key];
      if (field === undefined) return;
      if (typeof field !== 'string') throw new Error(`task metadata ${key} must be a string`);
      task[key] = field;
    };
    assignString('description');
    assignString('error');
    assignString('model');
    assignString('telemetryUnavailableReason');
    assignString('attestationPath');
    for (const key of ['endTime', 'pid', 'timeoutSeconds'] as const) {
      const field = value[key];
      if (field === undefined) continue;
      if (typeof field !== 'number' || !Number.isFinite(field)) {
        throw new Error(`task metadata ${key} must be a finite number`);
      }
      task[key] = field;
    }
    const exitCode = value['exitCode'];
    if (exitCode !== undefined) {
      if (exitCode !== null && (typeof exitCode !== 'number' || !Number.isInteger(exitCode))) {
        throw new Error('task metadata exitCode must be an integer or null');
      }
      task.exitCode = exitCode;
    }
    const signal = value['signal'];
    if (signal !== undefined) {
      if (signal !== null && typeof signal !== 'string') {
        throw new Error('task metadata signal must be a string or null');
      }
      task.signal = signal;
    }
    return task;
  }

  private pruneOldTasks(): void {
    if (this.tasks.size <= this.maxRecentTasks) return;
    const removable = [...this.tasks.values()]
      .filter((task) => task.status !== 'running' && (this.restoredDurable.has(task) || task.terminalPublished) &&
        (!task.notifyOnCompletion || task.notified || this.shuttingDown))
      .sort((a, b) => (a.endTime ?? a.startTime) - (b.endTime ?? b.startTime));
    while (this.tasks.size > this.maxRecentTasks && removable.length > 0) {
      const task = removable.shift();
      if (task) this.tasks.delete(task.id);
    }
  }
}
