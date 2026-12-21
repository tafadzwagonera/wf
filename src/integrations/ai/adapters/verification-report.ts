import { spawn, type ChildProcess } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import { colors } from '../../../common/presentation/theme';
import { needleSearchReminder } from '../prompt-fragments';
import { buildSkillReminder } from '../../../skills/skill-content';
import { appendToLogFile } from '../../../common/logger/log-file-writer';
import { signalProcessTree } from '../../../common/utils/signal-process-tree';
import { registerSigintHandler } from '../../../common/utils/sigint-registry';
import type { VerificationOutcome, VerificationScript } from '../../../common/types/agent.schema';

/**
 * Fills in 'skipped' entries for verification scripts that have no matching outcome.
 * Used by agent backends that track outcomes during the AI session.
 *
 * @param scripts - The full list of configured verification scripts.
 * @param outcomes - The outcomes collected during the session.
 * @returns A complete list of outcomes with skipped entries appended.
 */
export function resolveSkippedSteps(
  scripts: VerificationScript[],
  outcomes: VerificationOutcome[],
): VerificationOutcome[] {
  const result = [...outcomes];
  for (const script of scripts) {
    const alreadyRecorded = outcomes.some(
      o => o.command.includes(script.command) || script.command.includes(o.command),
    );
    if (!alreadyRecorded) {
      result.push({ id: script.id, command: script.command, policy: script.policy, status: 'skipped' });
    }
  }
  return result;
}

const statusIcons: Record<VerificationOutcome['status'], string> = {
  passed: colors.green('✔'),
  failed: colors.red('✖'),
  skipped: colors.yellow('⏭'),
  interrupted: colors.yellow('⏹'),
};

const SCRIPT_TIMEOUT_MS = 120_000;
const EARLY_EXIT_KILL_GRACE_MS = 500;
const MAX_GROUP_SIZE = 2;

const CD_PREFIX_PATTERN = /^cd\s+('[^']+'|"[^"]+"|\S+)\s*&&\s*(.+)$/;
const LEADING_BINARY_PATTERN = /^([\w./-]+)(?:\s|$)/;

type BinaryProbe = { status: 'found' } | { status: 'missing' } | { status: 'error'; message: string };

const liveRuns = new Set<ChildProcess>();

/**
 * Runs on 'exit', so a forced exit still stops the detached process groups.
 */
export const killLiveVerificationRunsSync = (): void => {
  for (const child of liveRuns) {
    signalProcessTree(child, 'SIGKILL');
  }
  liveRuns.clear();
};

process.on('exit', killLiveVerificationRunsSync);

const extractLeadingBinary = (command: string, repoDir: string): { binary: string; cwd: string } | null => {
  const trimmed = command.trim();
  const cdMatch = CD_PREFIX_PATTERN.exec(trimmed);
  if (!cdMatch) {
    const binaryMatch = LEADING_BINARY_PATTERN.exec(trimmed);
    return binaryMatch ? { binary: binaryMatch[1], cwd: repoDir } : null;
  }
  const target = cdMatch[1].replace(/^(['"])(.*)\1$/, '$2');
  const cwd = path.resolve(repoDir, target);
  const rest = cdMatch[2].trim();
  const binaryMatch = LEADING_BINARY_PATTERN.exec(rest);
  return binaryMatch ? { binary: binaryMatch[1], cwd } : null;
};

const probeBinary = (binary: string, cwd: string): Promise<BinaryProbe> => new Promise(resolve => {
  let settled = false;
  const settle = (probe: BinaryProbe): void => {
    if (settled) return;
    settled = true;
    if (probe.status === 'error') {
      appendToLogFile('WARN', `verification.probe-error binary=${binary} message=${probe.message}`, 'verification');
    }
    resolve(probe);
  };
  const child = spawn(`command -v ${binary}`, { cwd, shell: true, stdio: 'ignore' });
  child.once('error', (error: Error) => settle({ status: 'error', message: error.message }));
  child.once('close', (code: number | null) => settle({ status: code === 0 ? 'found' : 'missing' }));
});

const createSkippedOutcome = (script: VerificationScript, binary: string): VerificationOutcome => ({
  id: script.id,
  command: script.command,
  policy: script.policy,
  status: 'skipped',
  output: `${binary}: command not found`,
});

const createProbeFailedOutcome = (script: VerificationScript, message: string): VerificationOutcome => ({
  id: script.id,
  command: script.command,
  policy: script.policy,
  status: 'failed',
  output: `Binary probe failed: ${message}`,
});

const outcomeLines = {
  passed: { level: 'success', icon: '✔' },
  failed: { level: 'error', icon: '✖' },
  skipped: { level: 'warning', icon: '⏭' },
  interrupted: { level: 'warning', icon: '⏹' },
} as const;

const printOutcomeLine = (outcome: VerificationOutcome, presenter: CliPresenter): void => {
  const { level, icon } = outcomeLines[outcome.status];
  presenter.note(level, `    ${icon} ${outcome.command}`, 0);
};

class ScriptRun {
  private readonly timeoutMs: number;
  private readonly child: ReturnType<typeof spawn>;
  private readonly pattern: RegExp | undefined;
  private output = '';
  private matched = false;
  private interrupted = false;
  private settled = false;
  private timeout: ReturnType<typeof setTimeout> | undefined;
  private killGrace: ReturnType<typeof setTimeout> | undefined;
  private disposeSigint: (() => void) | undefined;

  constructor(
    private readonly script: VerificationScript,
    repoDir: string,
    timeoutMs: number,
  ) {
    this.timeoutMs = timeoutMs;
    this.pattern = script.earlyExitPattern ? new RegExp(script.earlyExitPattern) : undefined;
    this.child = spawn(script.command, { cwd: repoDir, shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    liveRuns.add(this.child);
  }

  run(): Promise<VerificationOutcome> {
    return new Promise(resolve => this.listen(resolve));
  }

  private listen(resolve: (outcome: VerificationOutcome) => void): void {
    this.disposeSigint = registerSigintHandler(this.interrupt);
    this.timeout = setTimeout(() => this.fail(resolve, 'Verification check timed out'), this.timeoutMs);
    this.child.stdout?.on('data', this.appendOutput);
    this.child.stderr?.on('data', this.appendOutput);
    this.child.once('error', error => this.fail(resolve, `Verification spawn failed: ${error.message}`));
    this.child.once('close', code => this.close(resolve, code));
  }

  private interrupt = (): void => {
    appendToLogFile('WARN', `verification.interrupted id=${this.script.id}`, 'verification');
    this.interrupted = true;
    this.terminate();
  };

  private appendOutput = (chunk: Buffer): void => {
    this.output = (this.output + chunk.toString()).slice(-4000);
    if (!this.pattern || this.matched || !this.pattern.test(this.output)) return;
    this.matched = true;
    this.terminate();
  };

  private close(resolve: (outcome: VerificationOutcome) => void, code: number | null): void {
    if (this.settled) return;
    if (this.interrupted) return this.finish(resolve, 'interrupted', 'Interrupted by SIGINT');
    if (!this.pattern) {
      if (code === 0) return this.finish(resolve, 'passed');
      return this.finish(resolve, 'failed', `Command exited with code ${code ?? 'unknown'}`);
    }
    if (this.matched) return this.finish(resolve, 'passed');
    this.terminate();
    this.finish(resolve, 'failed', `Command exited before early-exit match (code ${code ?? 'unknown'})`);
  }

  private fail(resolve: (outcome: VerificationOutcome) => void, diagnostic: string): void {
    appendToLogFile('WARN', `verification.failed id=${this.script.id} ${diagnostic}`, 'verification');
    this.terminate();
    signalProcessTree(this.child, 'SIGKILL');
    if (this.interrupted) return this.finish(resolve, 'interrupted', 'Interrupted by SIGINT');
    this.finish(resolve, 'failed', diagnostic);
  }

  private terminate(): void {
    if (this.settled) return;
    signalProcessTree(this.child, 'SIGTERM');
    if (this.killGrace) return;
    this.killGrace = setTimeout(() => signalProcessTree(this.child, 'SIGKILL'), EARLY_EXIT_KILL_GRACE_MS);
  }

  private finish(
    resolve: (outcome: VerificationOutcome) => void, status: VerificationOutcome['status'], diagnostic?: string,
  ): void {
    if (this.settled) return;
    this.settled = true;
    if (this.timeout) clearTimeout(this.timeout);
    if (this.killGrace) clearTimeout(this.killGrace);
    this.disposeSigint?.();
    liveRuns.delete(this.child);
    const outcome = { id: this.script.id, command: this.script.command, policy: this.script.policy, status };
    resolve(diagnostic === undefined ? outcome : { ...outcome, output: `${diagnostic}\n${this.output}`.slice(0, 4000) });
  }
}

type StopSignal = { requested: boolean };

const registerStopSignal = (): { stop: StopSignal; dispose: () => void } => {
  const stop: StopSignal = { requested: false };
  const dispose = registerSigintHandler(() => {
    stop.requested = true;
  });
  return { stop, dispose };
};

const createNotRunOutcome = (script: VerificationScript): VerificationOutcome => ({
  id: script.id,
  command: script.command,
  policy: script.policy,
  status: 'interrupted',
  output: 'Not run: verification interrupted',
});

const probeBlockingOutcome = async (
  script: VerificationScript, repoDir: string,
): Promise<VerificationOutcome | undefined> => {
  const result = extractLeadingBinary(script.command, repoDir);
  if (!result) return undefined;
  const { binary, cwd } = result;
  const probe = await probeBinary(binary, cwd);
  if (probe.status === 'missing') return createSkippedOutcome(script, binary);
  if (probe.status === 'error') return createProbeFailedOutcome(script, probe.message);
  return undefined;
};

const startScriptRun = async (
  script: VerificationScript, repoDir: string,
): Promise<VerificationOutcome> => {
  try {
    return await new ScriptRun(script, repoDir, SCRIPT_TIMEOUT_MS).run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendToLogFile('WARN', `verification.run-failed id=${script.id} message=${message}`, 'verification');
    return { id: script.id, command: script.command, policy: script.policy, status: 'failed', output: `Verification run failed: ${message}` };
  }
};

const runSingleScript = async (
  script: VerificationScript, repoDir: string, stop: StopSignal,
): Promise<VerificationOutcome> => {
  if (stop.requested) return createNotRunOutcome(script);
  const blocked = await probeBlockingOutcome(script, repoDir);
  if (stop.requested) return createNotRunOutcome(script);
  if (blocked) return blocked;
  return startScriptRun(script, repoDir);
};

const toRunGroups = (scripts: VerificationScript[]): VerificationScript[][] =>
  scripts.reduce<VerificationScript[][]>((acc, script) => {
    const last = acc.at(-1);
    const joinsLast = script.group && last && last.length < MAX_GROUP_SIZE && last[0].group === script.group;
    return joinsLast ? [...acc.slice(0, -1), [...last, script]] : [...acc, [script]];
  }, []);

const selectGroupMode = (): 'parallel' | 'sequential' => {
  const loadMeasurable = process.platform !== 'win32';
  const load = os.loadavg()[0];
  const mode = loadMeasurable && load < os.cpus().length / 2 ? 'parallel' : 'sequential';
  const loadLabel = loadMeasurable ? load.toFixed(2) : 'unavailable';
  appendToLogFile('INFO', `verification.group mode=${mode} load=${loadLabel}`, 'verification');
  return mode;
};

const runInOrder = async (
  group: VerificationScript[], repoDir: string, stop: StopSignal,
): Promise<VerificationOutcome[]> => {
  const outcomes: VerificationOutcome[] = [];
  for (const script of group) {
    const outcome = await runSingleScript(script, repoDir, stop);
    outcomes.push(outcome);
    if (outcome.status === 'interrupted') stop.requested = true;
  }
  return outcomes;
};

const runGroup = async (
  group: VerificationScript[], repoDir: string, stop: StopSignal,
): Promise<VerificationOutcome[]> => {
  if (group.length === 1) return [await runSingleScript(group[0], repoDir, stop)];
  if (selectGroupMode() === 'sequential') return runInOrder(group, repoDir, stop);
  return Promise.all(group.map(script => runSingleScript(script, repoDir, stop)));
};

const reportNotRun = (scripts: VerificationScript[], presenter: CliPresenter): VerificationOutcome[] => {
  if (scripts.length === 0) return [];
  const outcomes = scripts.map(script => createNotRunOutcome(script));
  for (const outcome of outcomes) printOutcomeLine(outcome, presenter);
  appendToLogFile('INFO', `verification.stopped remaining=${outcomes.length}`, 'verification');
  return outcomes;
};

const runGroupsUntilStopped = async (
  scripts: VerificationScript[], repoDir: string, stop: StopSignal, presenter: CliPresenter,
): Promise<VerificationOutcome[]> => {
  const outcomes: VerificationOutcome[] = [];
  const groups = toRunGroups(scripts);
  for (const [index, group] of groups.entries()) {
    const groupOutcomes = await runGroup(group, repoDir, stop);
    for (const outcome of groupOutcomes) printOutcomeLine(outcome, presenter);
    outcomes.push(...groupOutcomes);
    if (!stop.requested && !hasInterruptedOutcome(groupOutcomes)) continue;
    return [...outcomes, ...reportNotRun(groups.slice(index + 1).flat(), presenter)];
  }
  return outcomes;
};

/**
 * Runs each configured verification script programmatically. Consecutive scripts that share
 * a `group` value form a group of at most two; a group runs in parallel only while the
 * 1-minute load average is below half the CPU count, otherwise in order (always in order on
 * Windows, where the load average is unavailable). Groups run one
 * after another, and a group's ✔/✖/⏭ lines print after it ends, in input order. Scripts with an
 * early-exit pattern pass once their output matches; other scripts run to completion.
 * One Ctrl+C stops later steps: every step that never ran is reported as interrupted.
 * Returns one outcome per script with the exact configured command.
 *
 * @param scripts - Configured verification scripts to execute.
 * @param repoDir - Working directory for command execution.
 * @returns One outcome per script, in input order.
 */
export async function runProgrammaticVerification(
  scripts: VerificationScript[],
  repoDir: string,
  presenter: CliPresenter = new CliPresenter(),
): Promise<VerificationOutcome[]> {
  if (scripts.length === 0) return [];
  const { stop, dispose } = registerStopSignal();
  try {
    return await runGroupsUntilStopped(scripts, repoDir, stop, presenter);
  } finally {
    dispose();
  }
}

/**
 * Prints a deterministic verification report to the console.
 * Each step is printed with a status icon: ✔ passed, ✖ failed, ⏭ skipped, ⏹ interrupted.
 *
 * @param outcomes - The complete list of verification outcomes.
 */
export function printVerificationReport(
  outcomes: VerificationOutcome[], presenter: CliPresenter = new CliPresenter(),
): void {
  if (outcomes.length === 0) return;
  presenter.section('\n  Verification report:');
  for (const outcome of outcomes) {
    const icon = statusIcons[outcome.status];
    const policy = outcome.policy === 'enforced' ? colors.red('[enforced]') : colors.gray('[best_effort]');
    presenter.printValue(`    ${icon} ${policy} ${outcome.command}`);
  }
  presenter.blank();
}

/**
 * Returns the enforced outcomes that failed or were interrupted.
 *
 * @param outcomes - Verification outcomes to filter.
 * @returns Enforced outcomes with status 'failed' or 'interrupted'.
 */
export function getEnforcedFailures(outcomes: VerificationOutcome[]): VerificationOutcome[] {
  return outcomes.filter(o => o.policy === 'enforced' && (o.status === 'failed' || o.status === 'interrupted'));
}

/**
 * Reports whether any outcome was interrupted by Ctrl+C.
 *
 * @param outcomes - Verification outcomes to inspect.
 * @returns True if at least one outcome has status 'interrupted'.
 */
export function hasInterruptedOutcome(outcomes: VerificationOutcome[]): boolean {
  return outcomes.some(outcome => outcome.status === 'interrupted');
}

export const commandFailurePatterns = [
  /unrecognized option/i,
  /unknown option/i,
  /unrecognized CLI parameter/i,
  /was replaced by/i,
  /command not found/i,
  /no such file or directory/i,
  /not a valid option/i,
];

/**
 * Classifies a failed verification outcome as a command-level failure
 * (broken command that the AI cannot fix) or a code-level failure
 * (fixable by changing source code).
 *
 * @param outcome - A failed verification outcome with captured output.
 * @returns True if the failure is command-level (unfixable by AI).
 */
export function isCommandFailure(outcome: VerificationOutcome): boolean {
  const output = (outcome as { output?: string }).output ?? '';
  return commandFailurePatterns.some(p => p.test(output));
}

/**
 * Splits enforced failures into code failures (fixable) and command failures (unfixable).
 *
 * @param failures - Enforced-failed outcomes.
 * @returns Partitioned failures.
 */
export function partitionFailures(
  failures: VerificationOutcome[],
): { codeFailures: VerificationOutcome[]; commandFailures: VerificationOutcome[] } {
  const codeFailures: VerificationOutcome[] = [];
  const commandFailures: VerificationOutcome[] = [];
  for (const f of failures) {
    if (f.status === 'interrupted') continue;
    const target = isCommandFailure(f) ? commandFailures : codeFailures;
    target.push(f);
  }
  return { codeFailures, commandFailures };
}

/**
 * Builds a prompt instructing the AI to fix enforced verification failures.
 * Includes truncated command output so the AI can diagnose root causes.
 *
 * @param failures - Enforced-failed outcomes with captured output. Must be non-empty.
 * @returns The prompt string for the fix pass, or empty string if failures is empty.
 */
const buildFailureSection = (f: VerificationOutcome): string => {
  const output = (f as { output?: string }).output ?? '';
  const truncated = output.length > 500 ? `...${output.slice(-500)}` : output;
  return `Command: ${f.command}\nOutput:\n${truncated || '(no output captured)'}`;
};

const buildScopeNote = (scopedFiles: string[]): string =>
  `\n\nOnly modify files within this task's scope:\n${scopedFiles.join('\n')}\n`
  + `If a failure above is not caused by one of these files, treat it as a pre-existing issue unrelated `
  + `to this task — report it in your summary as a blocker rather than fixing it, and do not edit files `
  + `outside this list to work around it.\n\n`;

export function buildVerificationFixPrompt(
  failures: VerificationOutcome[], scopedFiles?: string[], skillNames?: string[],
): string {
  if (failures.length === 0) return '';
  const sections = failures.map(buildFailureSection).join('\n\n');
  const scopeNote = scopedFiles?.length ? buildScopeNote(scopedFiles) : '';
  return `The following enforced verification commands failed:\n\n${sections}\n\n`
    + `Read the error output above, identify the root cause of each failure, `
    + `and fix the code so all listed commands pass. ${needleSearchReminder} ${scopeNote}`
    + `Do not re-run the verification commands yourself — they will be re-run automatically after your changes. `
    + `Do not output any text or plan before making your first tool call.${buildSkillReminder(skillNames)}`;
}

/**
 * Default stall threshold: number of consecutive non-improving passes before the loop stops.
 * Used by continuation loops and the verification stall check.
 */
export const STALL_THRESHOLD = 2;

/**
 * Classifies verification output as passed or failed from an explicit error flag or outcome
 * keywords in the text; returns null when neither signal is present.
 */
export const detectVerificationStatus = (content: string, isError?: boolean): 'failed' | 'passed' | null => {
  if (isError || /(?:failed|failure|exit code [1-9]\d*|non-zero exit|error\b|errors\b)/i.test(content)) return 'failed';
  if (/(?:passed|success|succeeded|completed successfully|exit code 0)/i.test(content)) return 'passed';
  return null;
};

/**
 * Checks whether the verification failure count is decreasing.
 * Returns -1 to signal the loop should stop (stalled for `threshold` consecutive passes).
 *
 * @param currentFailures - Number of enforced failures in this pass.
 * @param previousFailures - Number of enforced failures in the prior pass.
 * @param stalledPasses - Running count of non-decreasing passes.
 * @param adapterLabel - Adapter label for log messages.
 * @param threshold - Number of consecutive non-improving passes before stopping (default: STALL_THRESHOLD).
 * @returns Updated stalledPasses count, or -1 to signal the loop should break.
 */
export function checkVerificationStall(
  currentFailures: number,
  previousFailures: number,
  stalledPasses: number,
  adapterLabel: string,
  threshold = STALL_THRESHOLD,
  presenter: CliPresenter = new CliPresenter(),
): number {
  const updated = currentFailures < previousFailures ? 0 : stalledPasses + 1;
  if (updated < threshold) return updated;
  presenter.note('warning', `\n  [${adapterLabel}] Verification failures not decreasing after ${threshold} passes — stopping`, 0);
  return -1;
}

export const countFailureUnits = (failures: VerificationOutcome[]): number =>
  failures.reduce((total, failure) => total + (failure.findingCount ?? 1), 0);

export type FailureSetHistory = Readonly<Record<string, number>>;

const failureSetKey = (failures: VerificationOutcome[]): string =>
  failures.map(failure => failure.id).sort((a, b) => a.localeCompare(b)).join(',');

export interface VerificationStallOptions {
  failures: VerificationOutcome[];
  history: FailureSetHistory;
  stalled: number;
  adapterLabel: string;
  threshold: number;
  presenter: CliPresenter;
}

export const advanceVerificationStall = (
  options: VerificationStallOptions,
): { stalled: number; history: FailureSetHistory } => {
  const { failures, history, adapterLabel, threshold, presenter } = options;
  const key = failureSetKey(failures);
  const units = countFailureUnits(failures);
  const best = history[key] ?? Infinity;
  const stalled = checkVerificationStall(units, best, options.stalled, adapterLabel, threshold, presenter);
  return { stalled, history: { ...history, [key]: Math.min(best, units) } };
};
