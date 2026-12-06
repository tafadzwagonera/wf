/**
 * Manual smoke test: a Codex session blocked on a .vue patch unlocks by running the printed load command
 *
 * Run: nr test:manual skill-gate-codex-load-unlock.smoke
 *
 * Verifies:
 *   1. with no sentinels, the deployed Stop command blocks and cites skill-gate.sh load
 *   2. running load exits 0 and prints sentinels for all three skills
 *   3. appending the load stdout to the transcript makes the Stop command pass silently
 *   4. a .ts patch passes with only the two universal sentinels
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { colors } from './support/colors';
import { codexStopCommandFor, runDeployedCommand, runSyncHooks, seedHome } from './support/deployed-hooks-harness';
import { createReporter, summarise } from './support/reporter';
import { isSilentPass, runGate, stopInput } from './support/skill-gate-harness';
import { createFakeHome as createMockHome, removeFakeHome } from './support/skills-sync-harness';

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const patchTranscriptLine = (file: string): string =>
  `${JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'custom_tool_call',
      name: 'apply_patch',
      input: `*** Begin Patch\n*** Update File: ${file}\n*** End Patch`,
    },
  })}\n`;

const outputTranscriptLine = (output: string): string =>
  `${JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', output } })}\n`;

const blockReasonOf = (stdout: string): string => {
  try {
    const parsed = JSON.parse(stdout) as { decision?: string; reason?: string };
    return parsed.decision === 'block' ? (parsed.reason ?? '') : '';
  } catch {
    return '';
  }
};

const stopCheck = (home: string, transcript: string) =>
  runDeployedCommand(codexStopCommandFor(home, 'skill-gate.sh check-stop'), {
    home,
    input: stopInput(transcript),
  });

const checkVueUnlocksViaLoad = (home: string, workDir: string): void => {
  console.log(colors.bold('\nTest 2: .vue patch unlocks via load'));
  const transcript = path.join(workDir, 'vue.jsonl');
  fs.writeFileSync(transcript, patchTranscriptLine('src/a.vue'));
  const reason = blockReasonOf(stopCheck(home, transcript).stdout);
  assert('blocks without sentinels', reason.length > 0);
  assert('block reason cites skill-gate.sh load', reason.includes('skill-gate.sh') && reason.includes(' load'), reason);
  const load = runGate('load');
  assert('load exits 0', load.status === 0, load.stderr);
  const skills = ['coding-style', 'test-driven-development', 'nuxt'];
  assert('load prints all three sentinels', skills.every(s => load.stdout.includes(`WF_SKILL_LOADED: ${s}`)));
  fs.appendFileSync(transcript, outputTranscriptLine(load.stdout));
  const unlocked = stopCheck(home, transcript);
  assert('passes after load output is in the transcript', isSilentPass(unlocked), unlocked.stdout + unlocked.stderr);
};

const checkTsNeedsUniversalAndTypescript = (home: string, workDir: string): void => {
  console.log(colors.bold('\nTest 3: .ts patch needs the universal and typescript sentinels'));
  const transcript = path.join(workDir, 'ts.jsonl');
  fs.writeFileSync(transcript, patchTranscriptLine('src/a.ts'));
  fs.appendFileSync(transcript, outputTranscriptLine('WF_SKILL_LOADED: coding-style'));
  fs.appendFileSync(transcript, outputTranscriptLine('WF_SKILL_LOADED: test-driven-development'));
  fs.appendFileSync(transcript, outputTranscriptLine('WF_SKILL_LOADED: typescript'));
  const result = stopCheck(home, transcript);
  assert('passes without the frontend sentinel', isSilentPass(result), result.stdout + result.stderr);
};

const runChecks = (home: string, workDir: string): void => {
  seedHome(home);
  console.log(colors.bold('Test 1: sync run'));
  const sync = runSyncHooks(home);
  assert('sync:hooks exits 0', sync.status === 0, sync.stderr);
  checkVueUnlocksViaLoad(home, workDir);
  checkTsNeedsUniversalAndTypescript(home, workDir);
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  skill-gate Codex load unlock smoke test\n')));
  const home = createMockHome();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-skill-gate-load-'));
  try {
    runChecks(home, workDir);
  } finally {
    removeFakeHome(home);
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  summarise(counts);
};

main();
