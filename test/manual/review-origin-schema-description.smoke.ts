/**
 * Manual smoke test: the output schema sent to the review backend tells the model to tag comment findings
 * as documentation
 *
 * Run (after `yarn build`): nr test:manual review-origin-schema-description.smoke
 *
 * Scenario: `node dist/main.js issue:review --silent --skip-verification` in a temp git repo with an uncommitted
 * change, review stage on the claude CLI backend. A fake `claude` records its argv and stdin prompt. The JSON
 * schema passed through `--json-schema` must describe `origin`: comment, JSDoc, README and Markdown findings must be
 * "documentation" and carry no risk.
 *
 * Config under test:
 *   stages: { review: { provider: 'anthropic', backend: 'cli' } }
 *
 * Verify:
 *   1. The review command exits 0
 *   2. The recorded call carries a `--json-schema` value that parses as JSON
 *   3. An `origin` property in that schema has a description containing `must be "documentation"` and
 *      `carry no risk`
 *   4. The `origin` enum still lists `comment-policy` and `documentation`
 *
 * Wire up: support/review-cli-harness.ts (temp git repo, fake `claude` on PATH, isolated HOME).
 * Teardown: the harness temp root is removed via cleanupReviewHarness.
 */
import * as fs from 'node:fs';
import { colors } from './support/colors';
import {
  cleanupReviewHarness, distMainPath, readReviewPrompt, runReview, setupReviewHarness,
} from './support/review-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const review = {
  summary: 'Smoke review',
  issues: [],
  suggestions: [],
  approved: true,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object';

const collectOriginNodes = (node: unknown): unknown[] => {
  if (!isRecord(node)) return [];
  const ownOrigin = isRecord(node['properties']) && node['properties']['origin'] ? [node['properties']['origin']] : [];
  return [...ownOrigin, ...Object.values(node).flatMap(collectOriginNodes)];
};

const collectStrings = (node: unknown, key: string): string[] => {
  if (!isRecord(node)) return [];
  const own = typeof node[key] === 'string' ? [node[key]] : [];
  return [...own, ...Object.values(node).flatMap(child => collectStrings(child, key))];
};

const collectEnumValues = (node: unknown): string[] => {
  if (!isRecord(node)) return [];
  const own = Array.isArray(node['enum']) ? node['enum'].map(String) : [];
  return [...own, ...Object.values(node).flatMap(collectEnumValues)];
};

const extractSchemaArg = (recordedCall: string): string => {
  const lines = recordedCall.split('\n');
  const flagIndex = lines.indexOf('--json-schema');
  return flagIndex >= 0 ? lines[flagIndex + 1] ?? '' : '';
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

function verifyOriginSchema(schema: unknown): void {
  const originNodes = collectOriginNodes(schema);
  assert('schema contains an origin property', originNodes.length > 0);
  const descriptions = originNodes.flatMap(node => collectStrings(node, 'description'));
  const described = descriptions.some(text => text.includes('must be "documentation"') && text.includes('carry no risk'));
  assert('origin description says documentation findings carry no risk', described, JSON.stringify(descriptions));
  const enumValues = originNodes.flatMap(collectEnumValues);
  assert('origin enum lists comment-policy and documentation',
    enumValues.includes('comment-policy') && enumValues.includes('documentation'), JSON.stringify(enumValues));
}

function verifyReviewCall(): void {
  const harness = setupReviewHarness('wf-review-origin-schema-', review);
  try {
    const { exitCode, output } = runReview(harness);
    assert('review command exits 0', exitCode === 0, output.slice(-600));
    const recordedCall = readReviewPrompt(harness, 1);
    const schema = parseJson(extractSchemaArg(recordedCall));
    assert('recorded call carries a parseable --json-schema value', schema !== undefined, recordedCall.slice(0, 400));
    verifyOriginSchema(schema);
  } finally {
    cleanupReviewHarness(harness);
  }
}

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

function main(): void {
  console.log(colors.bold(colors.cyan('\n  Review origin schema description — smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingDist();
  verifyReviewCall();
  summarise(counts);
}

main();
