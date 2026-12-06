/**
 * Manual smoke test: the review context lists all plan risks, most consequential first, with no cap
 *
 * Run (after `nest build`): nr test:manual review-plan-risks-ordering.smoke
 *
 * Scenario: `node dist/main.js issue <plan> --from implement --to review` with a plan holding 12 risks: ten `[low]`
 * risks (Risk 1 to Risk 10), then `[medium, risk 0.3]` "Unlikely medium", then `[high]` "Late high". A fake `claude`
 * records every prompt; the review prompt is the one carrying the "Known plan risks" heading.
 *
 * Verify:
 *   1. The command exits 0 and a review prompt with the `Known plan risks` heading was recorded.
 *   2. All 12 risks appear, including `Risk 10`, and the prompt does not contain `more omitted`.
 *   3. `Late high` appears before `Risk 1`.
 *   4. `Unlikely medium` is rendered as `[medium, risk 0.3] Unlikely medium` and appears after `Late high`.
 *   5. `Risk 1` through `Risk 10` keep their original relative order.
 *
 * Wire up: support/commit-stage-cli-harness.ts (temp repo, isolated HOME, AI stub) with the fake `claude` replaced by
 * one that records prompts. Requires `nest build`.
 * Teardown: temp repo, fake CLI and stub server are removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import {
  cleanupCommitScenario, createCommitScenario, GENERATED_SUBJECT, runIssueAsync, startCommitStub, stopCommitStub,
  type CommitScenario,
} from './support/commit-stage-cli-harness';
import { distMainPath } from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const HEADING = 'Known plan risks (context only; still report any defect you find)';

const recordingClaudeSource = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] === '--version') { console.log('2.1.316 (Claude Code)'); process.exit(0); }
const input = fs.readFileSync(0, 'utf8');
const dir = path.join(__dirname, 'recorded');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, fs.readdirSync(dir).length + '.txt'), process.argv.slice(2).join('\\n') + '\\n' + input);
const emit = message => console.log(JSON.stringify(message));
const schemaIndex = process.argv.indexOf('--json-schema');
const schemaArg = schemaIndex === -1 ? '' : process.argv[schemaIndex + 1];
if (schemaArg.includes('"suggestions"') && schemaArg.includes('"approved"')) {
  emit({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: {
    summary: 'ok', issues: [], suggestions: [], approved: true, traceProvenance: 'unavailable',
  }, session_id: 's1', num_turns: 1 });
} else {
  fs.appendFileSync('src/a.ts', '// implemented\\n');
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: path.resolve('src/a.ts') } }] } });
  emit({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's1', num_turns: 1 });
}
`;

const lowRisks = Array.from({ length: 10 }, (_, index) => ({ description: `Risk ${index + 1}`, severity: 'low' }));
const risks = [
  ...lowRisks,
  { description: 'Unlikely medium', severity: 'medium', risk: 0.3 },
  { description: 'Late high', severity: 'high' },
];

const seedScenario = (scenario: CommitScenario): void => {
  const { harness } = scenario;
  const plan = JSON.parse(fs.readFileSync(harness.planPath, 'utf-8'));
  fs.writeFileSync(harness.planPath, JSON.stringify({ ...plan, risks }), 'utf-8');
  fs.writeFileSync(path.join(harness.binDir, 'claude'), recordingClaudeSource, { mode: 0o755 });
};

const findReviewPrompt = (scenario: CommitScenario): string => {
  const dir = path.join(scenario.harness.binDir, 'recorded');
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir)
    .map(name => fs.readFileSync(path.join(dir, name), 'utf-8'))
    .find(prompt => prompt.includes(HEADING)) ?? '';
};

const verifyPrompt = (prompt: string): void => {
  assert('a review prompt carries the Known plan risks heading', prompt.length > 0);
  assert('all 12 risks are listed', risks.every(risk => prompt.includes(risk.description)), prompt.slice(0, 1500));
  assert('no "more omitted" line', !prompt.includes('more omitted'));
  assert('Late high is listed before Risk 1', prompt.indexOf('Late high') < prompt.indexOf('- [low] Risk 1\n'));
  assert('Unlikely medium renders its risk', prompt.includes('[medium, risk 0.3] Unlikely medium'));
  assert('Unlikely medium is listed after Late high', prompt.indexOf('Unlikely medium') > prompt.indexOf('Late high'));
  const positions = lowRisks.map(risk => prompt.indexOf(`- [low] ${risk.description}\n`));
  const inOrder = positions.every((position, index) => position >= 0 && position > (positions[index - 1] ?? -1));
  assert('Risk 1 to Risk 10 keep their original order', inOrder, positions.join(','));
};

const runScenario = async (stubBaseUrl: string): Promise<void> => {
  const scenario = createCommitScenario('wf-review-risks-', '2026-11-27-proj-4300-risk-order', {
    estimatedComplexity: 'medium',
  });
  try {
    seedScenario(scenario);
    const { exitCode, output } = await runIssueAsync(scenario, stubBaseUrl, { to: 'review' });
    assert('wf issue exits 0', exitCode === 0, output.slice(-600));
    verifyPrompt(findReviewPrompt(scenario));
  } finally {
    cleanupCommitScenario(scenario);
  }
};

async function main(): Promise<void> {
  console.log(colors.bold(colors.cyan('\n  Review plan risks ordering — smoke test\n')));
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist', 'Run `nest build` first.');
  } else {
    const stub = await startCommitStub(GENERATED_SUBJECT);
    try {
      await runScenario(stub.baseUrl);
    } finally {
      await stopCommitStub(stub);
    }
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
