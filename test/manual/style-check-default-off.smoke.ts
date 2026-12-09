/**
 * Manual smoke test: issue:implement does not run the style check unless stages.implement.styleCheck.enabled is true
 *
 * Run: nr test:manual style-check-default-off.smoke
 *
 * Scenario: `node dist/main.js issue:implement <plan> --silent --no-branch --skip-install` on the claude CLI backend.
 * The fake `claude` writes `src/bad.ts` with a nested ternary. Without a styleCheck block, and with
 * `styleCheck: { enabled: false }`, the run must finish with no style check, no fix round and no ESLint download.
 *
 * Config under test:
 *   Variant A: stages: { implement: { provider: 'anthropic', backend: 'cli' } }
 *   Variant B: stages: { implement: { provider: 'anthropic', backend: 'cli', styleCheck: { enabled: false } } }
 *   node dist/main.js issue:implement --help
 *
 * Verify:
 *   1. Each variant exits 0.
 *   2. Each variant starts no fix round: no "Fix pass" line and no fix prompt sent to the fake claude.
 *   3. Each variant prints no "Running style check", "Style check found" or "wf style check".
 *   4. Each variant leaves no <HOME>/.wf/tools/style-check folder.
 *   5. Each variant logs no "style-check.started" and no "style-check.skipped reason=policy-failed".
 *   6. issue:implement --help says the check is off by default and how to turn it on.
 *
 * Wire up: temp git repo plus fake `claude` on PATH (support/implement-cli-harness.ts); requires `yarn build`.
 * Teardown: the temp root (repo, bin, home, prompts) is removed.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { colors } from './support/colors';
import {
  cleanupHarness, countSpawns, distMainPath, readPrompt, readWfLogs, runImplement, setupImplementHarness,
  styleCheckToolDir, type ImplementHarness, type RunResult,
} from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const check = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const FIX_PROMPT_MARKER = 'enforced verification commands failed';

const countFixPrompts = (harness: ImplementHarness): number =>
  Array.from({ length: countSpawns(harness) }, (_unused, index) => readPrompt(harness, index + 1))
    .filter(prompt => prompt.includes(FIX_PROMPT_MARKER)).length;

const styleCheckOutputMarkers = ['Running style check', 'Style check found', 'wf style check'];

const variants: Array<{ name: string; styleCheck?: Record<string, unknown> }> = [
  { name: 'no styleCheck block' },
  { name: 'styleCheck.enabled false', styleCheck: { enabled: false } },
];

const checkRunOutput = (name: string, { exitCode, output }: RunResult, fixPrompts: number): void => {
  check(`${name}: the run exits 0`, exitCode === 0, output.slice(-800));
  check(`${name}: no fix pass is printed`, !output.includes('Fix pass'), output.slice(-800));
  check(`${name}: no fix prompt is sent`, fixPrompts === 0, `fixPrompts=${fixPrompts}`);
  const printed = styleCheckOutputMarkers.filter(marker => output.includes(marker));
  check(`${name}: no style check output`, printed.length === 0, printed.join(', '));
};

const checkNoStyleCheckTraces = (name: string, harness: ImplementHarness): void => {
  const logs = readWfLogs(harness);
  check(`${name}: no tool folder was created`, !fs.existsSync(styleCheckToolDir(harness)));
  check(`${name}: no style-check.started log line`, !logs.includes('style-check.started'));
  check(`${name}: no policy-failed skip log line`, !logs.includes('style-check.skipped reason=policy-failed'));
};

const runVariant = (variant: { name: string; styleCheck?: Record<string, unknown> }): void => {
  const harness = setupImplementHarness('wf-style-off-', 'writeNestedTernary', ['src/a.ts'], {
    ...(variant.styleCheck && { styleCheck: variant.styleCheck }),
  });
  try {
    const run = runImplement(harness, 120_000, { WF_HOME: undefined });
    checkRunOutput(variant.name, run, countFixPrompts(harness));
    checkNoStyleCheckTraces(variant.name, harness);
  } finally {
    cleanupHarness(harness);
  }
};

const checkHelpText = (): void => {
  const result = spawnSync('node', [distMainPath, 'issue:implement', '--help'], { cwd: os.tmpdir(), encoding: 'utf-8' });
  const help = `${result.stdout ?? ''}${result.stderr ?? ''}`.replaceAll(/\s*\n\s*/g, ' ');
  check('help says the style check is off by default', help.includes('(it is off by default)'), help.slice(0, 300));
  check(
    'help says how to turn the style check on',
    help.includes('set stages.implement.styleCheck.enabled to true to turn it on'),
  );
};

async function main(): Promise<void> {
  console.log(colors.bold('\n issue:implement: the style check is off unless styleCheck.enabled is true\n'));
  for (const variant of variants) runVariant(variant);
  checkHelpText();
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
