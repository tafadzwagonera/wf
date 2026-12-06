/**
 * Manual smoke test: the issue:plan prompt asks the model for a `risk` probability per plan risk
 *
 * Run (after `nest build`): nr test:manual plan-prompt-risk-field.smoke
 *
 * Scenario: `node dist/main.js issue:plan --action fix --custom-plan source.md --silent` with the plan stage on the
 * claude CLI backend. A fake `claude` records its stdin prompt and returns a plan whose risk carries `risk: 0.4`.
 *
 * Verify:
 *   1. The command exits 0 and writes a plan artifact under the isolated HOME.
 *   2. The prompt contains `"risk" (0 to 1 probability that the hazard actually occurs`.
 *   3. The prompt contains `do not pre-discount severity by risk`.
 *   4. The JSON example after `Return ONLY a valid JSON object. Reference:` parses and its first risk has a
 *      numeric `risk`.
 *   5. The saved plan artifact keeps `risk: 0.4`.
 *   6. The prompt tells the planner to start an unverifiable assumption's description with
 *      `Unverified assumption:`, to give it an explicit `risk`, and states the three outcomes.
 *   7. The prompt carries the estimation guidance (`call sites and consumers you traced`, `<= 0.3`) and still says
 *      `do not estimate complexity yourself`.
 *
 * Wire up: support/plan-cli-harness.ts (temp repo, fake `claude` on PATH, isolated HOME). Requires `nest build`.
 * Teardown: the temp root (repo, bin, home, prompts) is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import {
  cleanupPlanHarness, distMainPath, readPlanPrompt, runPlan, setupPlanHarness, type PlanHarness,
} from './support/plan-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const plan = {
  action: 'fix',
  summary: 'Smoke plan',
  steps: ['Add a note to repo/src/a.ts.'],
  affectedFiles: [{ filePath: 'repo/src/a.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [{ description: 'Shared module touched', severity: 'high', risk: 0.4 }],
};

const readSavedRisks = (harness: PlanHarness): { risk?: unknown }[] => {
  const dir = path.join(harness.homeDir, '.wf', 'repo');
  const file = fs.existsSync(dir) ? fs.readdirSync(dir).find(name => name.endsWith('-fix-plan.json')) : undefined;
  return file ? JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8')).risks ?? [] : [];
};

const readExampleRisk = (prompt: string): { risk?: unknown } | undefined => {
  const exampleLine = prompt.split('Return ONLY a valid JSON object. Reference:\n')[1]?.split('\n')[0] ?? '{}';
  return JSON.parse(exampleLine).risks?.[0];
};

const assumptionRulePhrases = [
  'start the risk\'s "description" with `Unverified assumption:`',
  'always give such a risk an explicit "risk" value',
  'confirmed with file:line evidence is not a risk',
  'refuted by the code is reported as a risk',
  'that the code refutes or that cannot be confirmed is discarded',
  'call sites and consumers you traced',
  '<= 0.3',
  'do not estimate complexity yourself',
];

function verifyAssumptionRule(prompt: string): void {
  for (const phrase of assumptionRulePhrases) {
    assert(`prompt contains: ${phrase}`, prompt.includes(phrase));
  }
}

function verifyPrompt(prompt: string): void {
  assert(
    'prompt describes the risk field',
    prompt.includes('"risk" (0 to 1 probability that the hazard actually occurs if the plan is carried out as written'),
    prompt.slice(0, 400),
  );
  assert('prompt forbids pre-discounting severity', prompt.includes('do not pre-discount severity by risk'));
  assert('JSON example risk has a numeric risk', typeof readExampleRisk(prompt)?.risk === 'number');
  verifyAssumptionRule(prompt);
}

function verifyPlanPrompt(): void {
  const harness = setupPlanHarness('wf-plan-risk-prompt-', plan, { 'src/a.ts': 'export {};\n' });
  try {
    const { exitCode, output } = runPlan(harness);
    assert('command exits 0', exitCode === 0, output.slice(-600));
    const savedRisks = readSavedRisks(harness);
    assert('saved plan artifact keeps risk 0.4', savedRisks[0]?.risk === 0.4, JSON.stringify(savedRisks));
    verifyPrompt(readPlanPrompt(harness, 1));
  } finally {
    cleanupPlanHarness(harness);
  }
}

function main(): void {
  console.log(colors.bold(colors.cyan('\n  Plan prompt risk field — smoke test\n')));
  if (fs.existsSync(distMainPath)) {
    verifyPlanPrompt();
  } else {
    fail('dist/main.js must exist', 'Run `nest build` first.');
  }
  summarise(counts);
}

main();
