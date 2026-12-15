/**
 * Manual smoke test: the plan prompt delivered to the backend contains the sub-agent delegation
 * guidance applied to every ticket, with the file:line evidence requirement
 *
 * Run (after `yarn build`): nr test:manual plan-subagent-prompt-guidance.smoke
 *
 * Scenario: `node dist/main.js issue:plan --action fix --custom-plan <source.md> --silent` with the
 * plan stage on the claude CLI backend and a temp git repo. A fake `claude` records the plan turn's
 * argv and stdin prompt, then returns a minimal valid plan.
 *
 * Config under test:
 *   stages: { plan: { provider: 'anthropic', backend: 'cli' } }
 *
 * Verify:
 *   1. The plan command exits 0.
 *   2. The plan-turn prompt contains the "Sub-agent delegation" section.
 *   3. It applies delegation whenever the investigator is available, without a multi-repo/multi-area condition.
 *   4. It names the three verification threads: reuse-candidate scope, call sites and consumers,
 *      and cited repository conventions.
 *   5. It requires file:line evidence and discards sub-agent reports without it.
 *   6. It states the per-band dispatch count instead of an inline fallback, calls delegation
 *      mandatory and forbids inline risk validation, and repeats the per-band check right before
 *      the plan JSON example.
 *   7. The section sits after the verification principles block and before "Return ONLY a valid
 *      JSON object" (the plan JSON schema example).
 *   8. It tells the main agent to delegate the investigation and keep the judgment, and explains
 *      why (an inline reader anchors on its first hypothesis and grades its own evidence).
 *   9. It requires every brief to demand exact quotes, to warn that uncited claims will be
 *      discarded, and never to ask the sub-agent to assign severity or risk.
 *
 * Wire up: support/plan-cli-harness.ts (temp git repo, fake `claude` on PATH, isolated HOME);
 * requires `yarn build`.
 * Teardown: the harness temp root (repo, bin, home, prompts) is removed.
 */
import * as fs from 'node:fs';
import { colors } from './support/colors';
import { cleanupPlanHarness, distMainPath, readPlanPrompt, runPlan, setupPlanHarness } from './support/plan-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const plan = {
  action: 'fix',
  summary: 'Smoke plan',
  steps: ['Add a note to repo/src/a.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/a.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [],
};

function verifyGuidanceContent(prompt: string): void {
  assert('prompt contains the Sub-agent delegation section', prompt.includes('Sub-agent delegation'),
    prompt.slice(0, 400));
  assert('prompt names reuse-candidate verification', prompt.includes('reuse candidate'));
  assert('prompt names call site and consumer tracing', prompt.includes('call sites and consumers'));
  assert('prompt names repository convention verification', prompt.includes('repository conventions'));
  assert('prompt requires file:line evidence', prompt.includes('file:line'));
  assert('prompt discards sub-agent reports without file:line evidence', prompt.includes('without file:line'));
  assert('prompt treats risks as working hypotheses', prompt.includes('working hypothesis'));
  assert('prompt asks for an evidence array', prompt.includes('"evidence"'));
}

function verifyDelegationScope(prompt: string): void {
  assert('prompt no longer scopes delegation to multi-repo/multi-area tickets',
    !prompt.includes('multiple repositories or distinct areas'));
  assert('prompt drops the single-repo fallback clause', !prompt.includes('single-repo, single-area ticket'));
  assert('prompt states the per-band dispatch count',
    prompt.replaceAll(/\s+/g, ' ').includes(
      'one shared by all medium-severity risks, and one shared by all low-severity risks'));
  assert('prompt makes delegation mandatory',
    prompt.replaceAll(/\s+/g, ' ').includes('is available, delegation is mandatory'));
  assert('prompt forbids inline risk validation', prompt.includes('Do not validate risks or step assumptions inline'));
}

function verifyOutputCheck(prompt: string): void {
  const checkIndex = prompt.indexOf('Before you return the plan, check every risk you list');
  assert('prompt repeats the delegation check', checkIndex >= 0);
  assert('delegation check follows the delegation section', checkIndex > prompt.indexOf('Sub-agent delegation —'));
  assert('delegation check precedes the plan JSON example',
    checkIndex < prompt.indexOf('Return ONLY a valid JSON object'));
}

function verifyJudgmentSplit(prompt: string): void {
  assert('prompt delegates investigation and keeps judgment',
    prompt.includes('Sub-agents investigate and the main agent judges'));
  assert('prompt explains that an inline reader anchors on its first hypothesis',
    prompt.includes('anchors on the first hypothesis'));
  assert('prompt explains that an inline reader grades its own evidence', prompt.includes('grades its own evidence'));
  assert('prompt requires briefs to demand exact quotes', prompt.includes('exact quote'));
  assert('prompt requires briefs to warn that uncited claims are discarded',
    prompt.includes('uncited claims will be discarded'));
  assert('prompt forbids briefs that ask for severity or risk',
    prompt.includes('must not ask the sub-agent to assign severity or risk'));
}

function verifyGuidancePosition(prompt: string): void {
  const verificationPosition = prompt.indexOf('Verification principles');
  const guidancePosition = prompt.indexOf('Sub-agent delegation —');
  const schemaPosition = prompt.indexOf('Return ONLY a valid JSON object');
  assert('sub-agent guidance follows the verification principles',
    verificationPosition >= 0 && guidancePosition > verificationPosition,
    `verification=${verificationPosition} guidance=${guidancePosition}`);
  assert('sub-agent guidance precedes the plan JSON schema example',
    schemaPosition >= 0 && guidancePosition < schemaPosition,
    `guidance=${guidancePosition} schema=${schemaPosition}`);
}

function verifyPlanPromptGuidance(): void {
  const harness = setupPlanHarness('wf-plan-subagent-prompt-', plan, { 'src/a.ts': 'export {};\n' });
  try {
    const { exitCode, output } = runPlan(harness);
    assert('plan command exits 0', exitCode === 0, output.slice(-600));
    const prompt = readPlanPrompt(harness, 1);
    verifyGuidanceContent(prompt);
    verifyDelegationScope(prompt);
    verifyOutputCheck(prompt);
    verifyJudgmentSplit(prompt);
    verifyGuidancePosition(prompt);
  } finally {
    cleanupPlanHarness(harness);
  }
}

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

function main(): void {
  console.log(colors.bold(colors.cyan('\n  Plan sub-agent prompt guidance — smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingDist();
  verifyPlanPromptGuidance();
  summarise(counts);
}

main();
