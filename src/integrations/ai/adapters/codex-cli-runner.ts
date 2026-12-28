import { ChildProcess, ChildProcessWithoutNullStreams, execSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { AiProviderError, ConfigurationError } from '../../../common/utils/errors';
import { buildGitShimEnvOverrides } from '../../../common/utils/git-shim-path';
import { stripProviderAuthEnv } from '../../../common/utils/strip-provider-auth-env';
import { trackLiveChild } from '../../../common/utils/live-child-registry';
import { signalProcessTree } from '../../../common/utils/signal-process-tree';
import { registerSigintHandler } from '../../../common/utils/sigint-registry';
import { type BoundedStderr, createBoundedStderr } from '../../../common/utils/bounded-stderr';
import { parseNdjsonLine } from './claude-cli-runner';
import { buildRunId, extractArgValue, logCliExit, logCliSpawn, logCliSpawnError } from './cli-run-logger';
import { formatUiDesignScreenshotPathsPromptSection } from '../prompt-fragments';
import type { UiDesignScreenshot } from '../../../common/types/ui-design-screenshot';

export interface CodexCliMessage {
  type: string;
  subtype?: string;
  result?: string;
  session_id?: string;
  is_error?: boolean;
  num_turns?: number;
  usage?: {
    input_tokens: number;
    output_tokens: number;
  };
  tool_name?: string;
  files?: Array<{ filename: string }>;
  summary?: string;
  thread_id?: string;
  item?: {
    id?: string;
    type?: string;
    tool?: string;
    receiver_thread_ids?: string[];
    text?: string;
    command?: string;
    exit_code?: number | null;
    status?: string;
    aggregated_output?: string;
  };
  [key: string]: unknown;
}

export interface CodexCliRunnerParams {
  prompt: string;
  appendSystemPrompt?: string;
  model: string;
  sessionId?: string;
  cwd: string;
  tools?: string[];
  permissionMode?: string;
  env?: Record<string, string>;
  screenshots?: UiDesignScreenshot[];
  outputSchemaPath?: string;
  configOverrides?: string[];
}

export const buildCodexStdinPrompt = (params: Pick<CodexCliRunnerParams, 'prompt' | 'screenshots'>): string => {
  if (!params.screenshots?.length) return params.prompt;
  const section = formatUiDesignScreenshotPathsPromptSection(params.screenshots.map(s => s.path));
  return `${params.prompt}\n\n${section}`;
};

export const CLI_TIMEOUT_MS = 15 * 60 * 1000;
export const CLI_INACTIVITY_TIMEOUT_MS = 2 * 60 * 1000;

const CODEX_ERROR_LINE_PATTERN = /^ERROR:\s*(.+)$/;

const SIGKILL_GRACE_MS = 5000;
const logContext = 'codex-cli';
const REQUIRED_CODEX_CLI_MAJOR = 0;
const REQUIRED_CODEX_CLI_MIN_MINOR = 147;
const SKIP_VERSION_CHECK_ENV = 'WF_SKIP_CLI_VERSION_CHECK';

const parseErrorMessageJson = (raw: string): string => {
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } };
    return parsed?.error?.message ?? raw;
  } catch {
    return raw;
  }
};

export const extractCodexErrorMessages = (stderr: string): string => {
  const errorLines = stderr
    .split('\n')
    .map(line => CODEX_ERROR_LINE_PATTERN.exec(line)?.[1])
    .filter((match): match is string => match !== undefined);

  if (errorLines.length === 0) return stderr;

  const unique = [...new Set(errorLines.map(parseErrorMessageJson))];
  return unique.join('; ');
};

export const parseCodexCliVersion = (raw: string): { major: number; minor: number; patch: number } | null => {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
};

const assertBinaryExists = (name: string, installUrl: string): void => {
  try {
    execSync(`command -v ${name}`, { stdio: 'pipe' });
  } catch {
    const displayName = name.charAt(0).toUpperCase() + name.slice(1);
    throw new ConfigurationError(`${displayName} CLI is not installed. Install it by following: ${installUrl}`);
  }
};

const getVersionOrThrow = (name: string): string => {
  try {
    return execSync(`${name} --version`, { stdio: 'pipe', encoding: 'utf-8' });
  } catch {
    throw new ConfigurationError(`${name} CLI version check failed. Run \`${name} --version\` to diagnose.`);
  }
};

const CODEX_UPGRADE_HINT = 'Upgrade: npm install -g @openai/codex@latest. Or set WF_SKIP_CLI_VERSION_CHECK=1 to bypass.';

const throwMajorMismatch = (vStr: string, requiredMajor: number, minMinor: number): never => {
  throw new ConfigurationError(
    `Incompatible Codex CLI version ${vStr}. `
    + `Required: major=${requiredMajor} (>=${requiredMajor}.${minMinor}). ${CODEX_UPGRADE_HINT}`
  );
};

const throwMinorTooOld = (vStr: string, requiredMajor: number, minMinor: number): never => {
  throw new ConfigurationError(
    `Codex CLI version ${vStr} is too old. Required: >=${requiredMajor}.${minMinor}. ${CODEX_UPGRADE_HINT}`
  );
};

const validateVersionRange = (
  version: { major: number; minor: number; patch: number },
  requiredMajor: number,
  minMinor: number,
): void => {
  const vStr = `${version.major}.${version.minor}.${version.patch}`;
  if (version.major !== requiredMajor) throwMajorMismatch(vStr, requiredMajor, minMinor);
  if (version.minor < minMinor) throwMinorTooOld(vStr, requiredMajor, minMinor);
};

export const assertCodexCliAvailable = (): void => {
  assertBinaryExists('codex', 'https://github.com/openai/codex');

  if (process.env[SKIP_VERSION_CHECK_ENV] === '1') return;

  const raw = getVersionOrThrow('codex');
  const version = parseCodexCliVersion(raw);

  if (!version) {
    throw new ConfigurationError(
      `Unrecognised Codex CLI version format: "${raw.trim()}". Set ${SKIP_VERSION_CHECK_ENV}=1 to bypass this check.`
    );
  }

  validateVersionRange(version, REQUIRED_CODEX_CLI_MAJOR, REQUIRED_CODEX_CLI_MIN_MINOR);
};

// Always passes --json so the CLI emits NDJSON on stdout; omitting it breaks parseNdjsonLine.
export const buildCodexCliArgs = (params: CodexCliRunnerParams): string[] => {
  if (params.sessionId) {
    const args = ['exec', '--json', 'resume', params.sessionId];
    if (params.model) args.push('--model', params.model);
    if (params.outputSchemaPath) args.push('--output-schema', params.outputSchemaPath);
    args.push(...(params.configOverrides ?? []));
    return args;
  }

  const args: string[] = ['exec', '--json'];
  if (params.model) args.push('--model', params.model);
  if (params.outputSchemaPath) args.push('--output-schema', params.outputSchemaPath);
  args.push(...(params.configOverrides ?? []));
  if (params.permissionMode === 'full-auto') args.push('--sandbox', 'workspace-write');
  return args;
};

interface KillState {
  killed: boolean;
  exited: boolean;
  timedOut: boolean;
  inactivityTimedOut: boolean;
  inactivityHandle: ReturnType<typeof setTimeout> | undefined;
  noProgress: boolean;
  consecutiveAgentMessages: number;
}

interface KillController {
  kill: () => void;
  timedOut: () => boolean;
  inactivityTimedOut: () => boolean;
  noProgress: () => boolean;
  observeMessage: (message: CodexCliMessage) => void;
  timeoutHandle: ReturnType<typeof setTimeout> | undefined;
}

export const MAX_CONSECUTIVE_AGENT_MESSAGES = 10;

const workItemTypes = new Set(['command_execution', 'file_change', 'mcp_tool_call', 'web_search']);

const isAgentTextMessage = (message: CodexCliMessage): boolean =>
  message.type === 'item.completed' && message.item?.type === 'agent_message';

const isWorkMessage = (message: CodexCliMessage): boolean => workItemTypes.has(message.item?.type ?? '');

/**
 * Guards against the two ways a codex child can spin without progressing: a text-only
 * loop (repeated agent messages with no command or file activity) trips the consecutive
 * counter and kills the child, and because agent text never resets the inactivity timer,
 * a slow-drip text loop dies at the inactivity timeout instead of the 15-minute wall clock.
 * Codex CLI has no stop-hook block cap or max-turns of its own — unlike Claude Code, which
 * self-terminates with `stop_hook_prevented` — so this is the only backstop.
 */
const makeObserveMessage = (
  state: KillState, resetInactivity: () => void, kill: () => void,
): ((message: CodexCliMessage) => void) => message => {
  if (isAgentTextMessage(message)) {
    state.consecutiveAgentMessages += 1;
    if (state.consecutiveAgentMessages < MAX_CONSECUTIVE_AGENT_MESSAGES) return;
    state.noProgress = true;
    kill();
    return;
  }
  if (isWorkMessage(message)) state.consecutiveAgentMessages = 0;
  resetInactivity();
};

const writePrompt = (child: ChildProcessWithoutNullStreams, prompt?: string): void => {
  if (!prompt) return;
  child.stdin.write(prompt);
  child.stdin.end();
};

const spawnCodexProcess = (args: string[], cwd: string,
  env?: Record<string, string>, prompt?: string): ChildProcessWithoutNullStreams => {
  const mergedEnv = { ...process.env, ...env };
  const child = spawn('codex', args, {
    cwd,
    env: stripProviderAuthEnv({ ...mergedEnv, ...buildGitShimEnvOverrides(mergedEnv), WF_MANAGED_SESSION: '1' }),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  });
  trackLiveChild(child);
  writePrompt(child, prompt);
  return child;
};

/**
 * Escalates to SIGKILL on the process group when SIGTERM did not land within the grace period.
 *
 * Liveness comes from `state.exited`, populated by the child's own `exit` listener. The
 * previous guard read `proc.killed`, which only reports that a signal was *sent* — the
 * preceding SIGTERM always set it, so the escalation never ran.
 *
 * @param proc - Spawned codex child process
 * @param state - Mutable kill state carrying the observed exit
 */
const escalateToSigkill = (proc: ChildProcess, state: KillState): void => {
  if (state.exited) return;
  signalProcessTree(proc, 'SIGKILL');
};

const makeKillFn = (proc: ChildProcess, state: KillState): (() => void) => {
  proc.once('exit', () => {
    state.exited = true;
  });
  return () => {
    if (state.killed) return;
    state.killed = true;
    if (state.inactivityHandle) clearTimeout(state.inactivityHandle);
    signalProcessTree(proc, 'SIGTERM');
    setTimeout(() => escalateToSigkill(proc, state), SIGKILL_GRACE_MS).unref();
  };
};

const makeResetInactivity = (
  state: KillState, inactivityMs: number, onInactivity: () => void,
): (() => void) => {
  return () => {
    if (!state.inactivityHandle || state.killed) return;
    clearTimeout(state.inactivityHandle);
    state.inactivityHandle = setTimeout(onInactivity, inactivityMs);
  };
};

const buildTimers = (
  state: KillState, wallClockMs: number, inactivityMs: number, kill: () => void,
) => {
  const onTimeout = () => {
    state.timedOut = true;
    kill();
  };
  const onInactivity = () => {
    state.inactivityTimedOut = true;
    kill();
  };
  state.inactivityHandle = inactivityMs > 0 ? setTimeout(onInactivity, inactivityMs) : undefined;
  const timeoutHandle = wallClockMs > 0 ? setTimeout(onTimeout, wallClockMs) : undefined;
  return { timeoutHandle, resetInactivity: makeResetInactivity(state, inactivityMs, onInactivity) };
};

const buildKillController = (proc: ChildProcess, wallClockMs: number, inactivityMs: number): KillController => {
  const state: KillState = {
    killed: false, exited: false, timedOut: false, inactivityTimedOut: false, inactivityHandle: undefined,
    noProgress: false, consecutiveAgentMessages: 0,
  };
  const kill = makeKillFn(proc, state);
  const { timeoutHandle, resetInactivity } = buildTimers(state, wallClockMs, inactivityMs, kill);
  return {
    kill, timeoutHandle,
    observeMessage: makeObserveMessage(state, resetInactivity, kill),
    timedOut: () => state.timedOut,
    inactivityTimedOut: () => state.inactivityTimedOut,
    noProgress: () => state.noProgress,
  };
};

const collectCodexResult = (yieldedAny: boolean, stderrCollector: BoundedStderr): void => {
  if (yieldedAny || stderrCollector.isEmpty()) return;
  const stderr = stderrCollector.text().trim();
  if (!stderr) return;
  throw new AiProviderError(`Codex CLI failed: ${extractCodexErrorMessages(stderr)}`);
};

export const buildTimeoutMessage = (wallClockMs: number): CodexCliMessage => ({
  type: 'error',
  subtype: 'timeout',
  is_error: true,
  result: `Codex CLI timed out after ${Math.round(wallClockMs / 1000)}s without returning a result.`,
});

export const buildInactivityTimeoutMessage = (inactivityMs: number): CodexCliMessage => ({
  type: 'error',
  subtype: 'inactivity_timeout',
  is_error: true,
  result: `Codex CLI timed out after ${Math.round(inactivityMs / 1000)}s of inactivity.`,
});

export const buildNoProgressMessage = (count: number): CodexCliMessage => ({
  type: 'error',
  subtype: 'no_progress',
  is_error: true,
  result: `Codex CLI emitted ${count} consecutive agent messages without running a command or editing files; `
    + 'aborted as stalled.',
});

const attachStderrCollector = (proc: ChildProcessWithoutNullStreams): BoundedStderr => {
  const stderr = createBoundedStderr();
  proc.stderr.on('data', (chunk: Buffer) => stderr.append(chunk));
  return stderr;
};

interface CodexSession {
  rl: ReturnType<typeof createInterface>;
  stderrCollector: BoundedStderr;
  ctrl: KillController;
  yieldedRef: [boolean];
}

const buildCodexSession = (
  child: ChildProcessWithoutNullStreams, wallClockMs: number, inactivityMs: number,
): CodexSession => {
  return {
    rl: createInterface({ input: child.stdout }),
    stderrCollector: attachStderrCollector(child),
    ctrl: buildKillController(child, wallClockMs, inactivityMs),
    yieldedRef: [false],
  };
};

async function* readCodexLines(
  rl: ReturnType<typeof createInterface>,
  yieldedRef: [boolean],
  observeMessage: (message: CodexCliMessage) => void,
): AsyncGenerator<CodexCliMessage, void, undefined> {
  for await (const line of rl) {
    const message = parseNdjsonLine(line) as CodexCliMessage | null;
    if (message) {
      yieldedRef[0] = true;
      observeMessage(message);
      yield message;
    }
  }
}

const installCodexSigintHandler = (child: ChildProcess, rl: ReturnType<typeof createInterface>): () => void =>
  registerSigintHandler(() => {
    signalProcessTree(child, 'SIGINT');
    rl.close();
  });

const cleanupCodexSession = (
  disposeSigint: () => void, ctrl: KillController, rl: ReturnType<typeof createInterface>,
): void => {
  disposeSigint();
  if (ctrl.timeoutHandle) clearTimeout(ctrl.timeoutHandle);
  rl.close();
  ctrl.kill();
};

async function* runCodexStream(
  session: CodexSession, disposeSigint: () => void,
): AsyncGenerator<CodexCliMessage, void, undefined> {
  try {
    yield* readCodexLines(session.rl, session.yieldedRef, session.ctrl.observeMessage);
  } finally {
    cleanupCodexSession(disposeSigint, session.ctrl, session.rl);
  }
}

const resolveTerminationMessage = (
  ctrl: KillController, wallClockMs: number, inactivityMs: number,
): CodexCliMessage | undefined => {
  if (ctrl.noProgress()) return buildNoProgressMessage(MAX_CONSECUTIVE_AGENT_MESSAGES);
  if (ctrl.timedOut()) return buildTimeoutMessage(wallClockMs);
  if (ctrl.inactivityTimedOut()) return buildInactivityTimeoutMessage(inactivityMs);
  return undefined;
};

const watchCodexChild = (opts: { child: ChildProcess; runId: string; startedAtMs: number }) => {
  const spawnErrorRef: { error?: NodeJS.ErrnoException } = {};
  opts.child.once('exit', (code, signal) =>
    logCliExit({
      runId: opts.runId, exitRecord: { exited: true, code, signal },
      elapsedMs: Date.now() - opts.startedAtMs, context: logContext,
    }));
  opts.child.once('error', (error: NodeJS.ErrnoException) => {
    spawnErrorRef.error = error;
    logCliSpawnError({ runId: opts.runId, error, context: logContext });
  });
  return spawnErrorRef;
};

const throwCodexSpawnError = (error: NodeJS.ErrnoException): never => {
  throw new AiProviderError(
    `Codex CLI finished without returning a result: failed to start: ${error.message}`,
    { subtype: 'spawn_error', code: error.code }, true, 'stall'
  );
};

export async function* spawnCodex(
  args: string[], cwd: string, prompt?: string, env?: Record<string, string>,
  wallClockMs = CLI_TIMEOUT_MS, inactivityMs = CLI_INACTIVITY_TIMEOUT_MS,
): AsyncGenerator<CodexCliMessage, void, undefined> {
  const runId = buildRunId();
  const startedAtMs = Date.now();
  const child = spawnCodexProcess(args, cwd, env, prompt);
  const spawnErrorRef = watchCodexChild({ child, runId, startedAtMs });
  logCodexSpawn({ runId, args, cwd, env, prompt, wallClockMs, inactivityMs });
  yield* streamCodexRun(child, wallClockMs, inactivityMs, spawnErrorRef);
}

const logCodexSpawn = (opts: {
  runId: string; args: string[]; cwd: string; env?: Record<string, string>; prompt?: string;
  wallClockMs: number; inactivityMs: number;
}): void =>
  logCliSpawn({
    runId: opts.runId, binary: 'codex', model: extractArgValue(opts.args, '--model'), cwd: opts.cwd,
    args: opts.args, envKeys: Object.keys(opts.env ?? {}), promptChars: opts.prompt?.length ?? 0,
    wallClockMs: opts.wallClockMs, inactivityMs: opts.inactivityMs, context: logContext,
  });

async function* streamCodexRun(
  child: ChildProcessWithoutNullStreams, wallClockMs: number, inactivityMs: number,
  spawnErrorRef: { error?: NodeJS.ErrnoException },
): AsyncGenerator<CodexCliMessage, void, undefined> {
  const session = buildCodexSession(child, wallClockMs, inactivityMs);
  yield* runCodexStream(session, installCodexSigintHandler(child, session.rl));
  const terminationMsg = resolveTerminationMessage(session.ctrl, wallClockMs, inactivityMs);
  if (terminationMsg) {
    yield terminationMsg;
    return;
  }
  if (spawnErrorRef.error && !session.yieldedRef[0]) throwCodexSpawnError(spawnErrorRef.error);
  collectCodexResult(session.yieldedRef[0], session.stderrCollector);
}
