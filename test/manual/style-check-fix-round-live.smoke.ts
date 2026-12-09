/**
 * Manual smoke test: with styleCheck.enabled true, a style finding in the agent's edit is printed, logged and sent
 * back for a fix round
 *
 * Run: nr test:manual style-check-fix-round-live.smoke
 *
 * Scenario: `node dist/main.js issue:implement <plan> --silent --no-branch --skip-install` on the claude CLI backend
 * with the style check turned on. The fake `claude` writes `src/bad.ts` with a nested ternary; the only policy step
 * passes, so wf installs ESLint into <HOME>/.wf/tools/style-check/ (network, up to 5 minutes), reports the finding
 * and starts a fix round. On the fix prompt the fake claude removes the ternary and the next pass is clean.
 * `-live`: the install downloads from the real npm registry.
 *
 * Config under test:
 *   stages: { implement: { provider: 'anthropic', backend: 'cli', styleCheck: { enabled: true } } }
 *
 * Verify:
 *   1. The run exits 0.
 *   2. Output contains "Running style check on 1 file(s)" and a `src/bad.ts:<line> no-nested-ternary` finding line.
 *   3. Output contains "Fix pass" and "enforced verification(s) failed".
 *   4. The fix prompt sent to the fake claude names `no-nested-ternary` and `src/bad.ts`.
 *   5. The last "Verification report:" lists "wf style check" as passed (✔).
 *   6. The wf log has install-completed, started files=1, the finding, and a later completed findings=0.
 *   7. The tool folder carries `.installed` and no leftover eslint.config.*.mjs file.
 *
 * Wire up: temp git repo plus fake `claude` on PATH (support/implement-cli-harness.ts); requires `yarn build` and
 * network access.
 * Teardown: the temp root (repo, bin, home with the downloaded tool folder, prompts) is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import {
  cleanupHarness, countSpawns, readPrompt, readWfLogs, runImplement, setupImplementHarness, styleCheckToolDir,
  type ImplementHarness,
} from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const check = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const FIX_PROMPT_MARKER = 'enforced verification commands failed';
const INSTALL_TIMEOUT_IN_MS = 420_000;
const TOOL_VERSION_FOLDER = 'eslint-10.16.0';

const passingVerification = {
  targeted: [{ id: 'always-passes', run: 'true', policy: 'enforced', reason: 'keeps the policy steps green' }],
};

const findFixPrompt = (harness: ImplementHarness): string =>
  Array.from({ length: countSpawns(harness) }, (_unused, index) => readPrompt(harness, index + 1))
    .find(prompt => prompt.includes(FIX_PROMPT_MARKER)) ?? '';

const checkTerminal = (exitCode: number | null, output: string): void => {
  check('the run exits 0', exitCode === 0, output.slice(-1200));
  check('the style check runs on the new file', output.includes('Running style check on 1 file(s)'), output.slice(-1200));
  check('the finding is printed with file and line', /src\/bad\.ts:\d+ no-nested-ternary/.test(output));
  check('a fix pass starts', output.includes('Fix pass') && output.includes('enforced verification(s) failed'));
  const report = output.slice(output.lastIndexOf('Verification report:'));
  check('the final report shows the style check passed', /✔[^\n]*wf style check/.test(report), report.slice(0, 400));
};

const checkFixPrompt = (fixPrompt: string): void => {
  check(
    'the fix prompt names the rule and the file',
    fixPrompt.includes('no-nested-ternary') && fixPrompt.includes('src/bad.ts'),
    fixPrompt.slice(0, 600),
  );
};

const checkLog = (logs: string): void => {
  check('the log records the install', logs.includes('style-check.install-completed durationMs='));
  check('the log records the started event', logs.includes('style-check.started files=1'));
  check('the log records the finding', /style-check\.finding src\/bad\.ts:\d+ no-nested-ternary/.test(logs));
  const firstFinding = logs.indexOf('style-check.finding');
  const clean = logs.indexOf('style-check.completed findings=0', firstFinding);
  check('a later pass completes with no findings', firstFinding >= 0 && clean > firstFinding);
};

const checkToolFolder = (harness: ImplementHarness): void => {
  const toolDir = path.join(styleCheckToolDir(harness), TOOL_VERSION_FOLDER);
  check('the tool folder carries the install marker', fs.existsSync(path.join(toolDir, '.installed')));
  const leftovers = fs.existsSync(toolDir) ? fs.readdirSync(toolDir).filter(name => /^eslint\.config\..*\.mjs$/.test(name)) : [];
  check('no per-run eslint config is left behind', leftovers.length === 0, leftovers.join(', '));
};

const runScenario = (): void => {
  const harness = setupImplementHarness('wf-style-fix-live-', 'nestedTernaryThenFix', ['src/a.ts'], {
    styleCheck: { enabled: true },
    verification: passingVerification,
  });
  try {
    const { exitCode, output } = runImplement(harness, INSTALL_TIMEOUT_IN_MS, { WF_HOME: undefined });
    checkTerminal(exitCode, output);
    checkFixPrompt(findFixPrompt(harness));
    checkLog(readWfLogs(harness));
    checkToolFolder(harness);
  } finally {
    cleanupHarness(harness);
  }
};

async function main(): Promise<void> {
  console.log(colors.bold('\n issue:implement: a style finding is sent back for a fix round (live npm install)\n'));
  runScenario();
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
