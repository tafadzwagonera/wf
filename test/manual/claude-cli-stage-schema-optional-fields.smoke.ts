/**
 * Manual smoke test: Claude CLI plan and review stages receive a schema that keeps optional fields optional
 *
 * Run: nr test:manual claude-cli-stage-schema-optional-fields.smoke
 *
 * Scenario: wf spawns `claude` with the stage JSON schema in `--json-schema`. The schema used to list every
 * field as required, contradicting the prompt's "omit optional fields" rule, so the CLI rejected the model's
 * answer and retried inside one process. Optional fields must stay out of `required`.
 *
 * Config under test:
 *   ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', default: true }]
 *   stages: { plan: { provider: 'anthropic', backend: 'cli' }, review: { provider: 'anthropic', backend: 'cli' } }
 *
 * Verify:
 *   1. `issue:plan` exits 0 and the fake `claude` received a `--json-schema` argument that parses as JSON.
 *   2. The plan schema's `required` array does not contain `risks`.
 *   3. `issue:review` exits 0 and its `--json-schema` `required` array omits `approvalReason`, `callStack`
 *      and `stateTransition`.
 *   4. Neither schema contains `$schema`.
 *   5. Neither schema wraps an optional property in `anyOf` with a null type.
 *   6. Both spawned `claude` commands carry `--disallowedTools ScheduleWakeup`.
 *   7. The review prompt tells the model to return the final review exactly once.
 *
 * Wire up: plan-cli-harness and review-cli-harness (temp repo, fake `claude`, isolated HOME) run against dist/.
 * Teardown: remove both temp harness trees.
 */

import * as fs from 'node:fs';
import { createReporter, summarise } from './support/reporter';
import { cleanupPlanHarness, distMainPath, readPlanPrompt, runPlan, setupPlanHarness } from './support/plan-cli-harness';
import {
  cleanupReviewHarness, readRecordedArg, readReviewPrompt, runReview, setupReviewHarness,
} from './support/review-cli-harness';

const { counts, pass, fail } = createReporter();

type SchemaShape = { required?: string[]; properties?: Record<string, unknown> };

const validPlan = {
  action: 'fix', summary: 'Plan under test', steps: ['Step 1'], estimatedComplexity: 'low', affectedRepositories: ['repo'],
};
const validReview = { summary: 'Looks fine', issues: [], approved: true, suggestions: [] };

const parseSchema = (recordedCall: string, label: string): SchemaShape | undefined => {
  const raw = readRecordedArg(recordedCall, '--json-schema');
  if (raw === undefined) {
    fail(`${label}: fake claude received no --json-schema argument`, recordedCall.slice(0, 300));
    return undefined;
  }
  try {
    const schema = JSON.parse(raw) as SchemaShape;
    pass(`${label}: --json-schema argument parses as JSON`);
    return schema;
  } catch {
    fail(`${label}: --json-schema argument is not valid JSON`, raw.slice(0, 300));
    return undefined;
  }
};

const checkOptionalFieldsNotRequired = (label: string, schema: SchemaShape, fields: string[]): void => {
  const leaked = fields.filter(field => schema.required?.includes(field));
  if (leaked.length === 0) pass(`${label}: ${fields.join(', ')} not required`);
  else fail(`${label}: optional fields listed as required`, leaked.join(', '));
};

const checkNoDraftKeyOrForcedNull = (label: string, schema: SchemaShape): void => {
  const serialized = JSON.stringify(schema);
  if (serialized.includes('$schema')) fail(`${label}: schema still contains $schema`);
  else pass(`${label}: schema has no $schema key`);
  const forcedNull = Object.entries(schema.properties ?? {})
    .filter(([key]) => !schema.required?.includes(key))
    .filter(([, value]) => JSON.stringify(value).includes('"type":"null"'))
    .map(([key]) => key);
  if (forcedNull.length === 0) pass(`${label}: no optional property forced nullable`);
  else fail(`${label}: optional properties forced nullable`, forcedNull.join(', '));
};

const checkScheduleWakeupBlocked = (label: string, recordedCall: string): void => {
  const disallowed = readRecordedArg(recordedCall, '--disallowedTools');
  if (disallowed === 'ScheduleWakeup') pass(`${label}: ScheduleWakeup is disallowed`);
  else fail(`${label}: expected --disallowedTools ScheduleWakeup`, String(disallowed));
};

const checkReviewSubmitOnce = (recordedCall: string): void => {
  if (recordedCall.includes('Return the final review exactly once')) pass('review: prompt says to return the review once');
  else fail('review: prompt should say to return the final review exactly once', recordedCall.slice(0, 300));
};

const checkPlanStage = (): void => {
  const harness = setupPlanHarness('wf-schema-optional-plan-', validPlan);
  try {
    const { exitCode, output } = runPlan(harness);
    if (exitCode === 0) pass('plan: issue:plan exits 0');
    else fail('plan: issue:plan should exit 0', output);
    checkScheduleWakeupBlocked('plan', readPlanPrompt(harness, 1));
    const schema = parseSchema(readPlanPrompt(harness, 1), 'plan');
    if (!schema) return;
    checkOptionalFieldsNotRequired('plan', schema, ['risks']);
    checkNoDraftKeyOrForcedNull('plan', schema);
  } finally {
    cleanupPlanHarness(harness);
  }
};

const checkReviewCall = (recordedCall: string): void => {
  checkScheduleWakeupBlocked('review', recordedCall);
  checkReviewSubmitOnce(recordedCall);
  const schema = parseSchema(recordedCall, 'review');
  if (!schema) return;
  checkOptionalFieldsNotRequired('review', schema, ['approvalReason', 'callStack', 'stateTransition']);
  checkNoDraftKeyOrForcedNull('review', schema);
};

const checkReviewStage = (): void => {
  const harness = setupReviewHarness('wf-schema-optional-review-', validReview);
  try {
    const { exitCode, output } = runReview(harness);
    if (exitCode === 0) pass('review: issue:review exits 0');
    else fail('review: issue:review should exit 0', output);
    checkReviewCall(readReviewPrompt(harness, 1));
  } finally {
    cleanupReviewHarness(harness);
  }
};

const main = (): void => {
  if (!fs.existsSync(distMainPath)) {
    fail('dist/main.js must exist before running this smoke test', 'Run `yarn build` first.');
    process.exit(1);
  }
  console.log('\n Claude CLI stage schemas keep optional fields optional\n');
  checkPlanStage();
  checkReviewStage();
  summarise(counts);
};

main();
