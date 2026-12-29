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

const extractSchemaExample = (prompt: string): Record<string, unknown> | null => {
  const referenceMarker = prompt.indexOf('Return ONLY a valid JSON object. Reference:');
  if (referenceMarker < 0) return null;
  const start = prompt.indexOf('{"summary"', referenceMarker);
  if (start < 0) return null;
  const end = prompt.indexOf('\n', start);
  const line = end < 0 ? prompt.slice(start) : prompt.slice(start, end);
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

const extractIssues = (parsed: Record<string, unknown>): Record<string, unknown>[] =>
  Array.isArray(parsed['issues']) ? parsed['issues'] as Record<string, unknown>[] : [];

const isLowRisk = (issue: Record<string, unknown>, ceiling: number): boolean =>
  typeof issue['risk'] === 'number' && issue['risk'] <= ceiling;

function verifyDefinition(prompt: string): void {
  assert('prompt defines risk as the probability a real user of the live system encounters the issue',
    prompt.includes('the probability (0 to 1) that a real user of the live system encounters the issue, '
      + 'given how often the triggering input or state occurs in production, how many users reach it, '
      + 'and whether guards, gating or config make it rare or unreachable'),
    prompt.slice(0, 400));
  assert('prompt no longer defines risk as manifesting in reality',
    !prompt.includes('manifests in reality'));
}

const normalizeWhitespace = (text: string): string => text.replaceAll(/\s+/g, ' ');

const estimationPhrases = [
  'how often does the triggering input or state occur in real use',
  'how many users are exposed (everyone, one market, an admin only)',
  'do guards, validation, feature gating or config upstream make it rare or unreachable',
  'Score low (<= 0.3) when only a rare path reaches it',
  'what the person who hits it perceives',
  'is rare: score it at or below 0.3 unless the diff shows it is common',
  'treat a layout shift below the first screen as off-screen',
  'risk is the product, so it never exceeds the chance the path is reached',
  'state the gate, flag or config that bounds the path in the issue message',
];

const subAgentPhrases = [
  'the callers or entry points, and the guard, gate or config that decides how often the path runs',
  'the viewport position and timing',
];

const documentationRulePhrases = [
  'never attach a risk score to them',
  'omit the "risk" field entirely',
];

function verifyPhrases(label: string, prompt: string, phrases: string[]): void {
  const flattened = normalizeWhitespace(prompt);
  for (const phrase of phrases) assert(`${label} contains "${phrase}"`, flattened.includes(phrase));
}

function verifySchemaExample(prompt: string): void {
  const parsed = extractSchemaExample(prompt);
  if (!parsed) {
    fail('schema example JSON should parse', prompt.slice(0, 400));
    return;
  }
  const issues = extractIssues(parsed);
  assert('schema example has a low-risk medium code issue',
    issues.some(issue => issue['severity'] === 'medium' && isLowRisk(issue, 0.2)), JSON.stringify(issues));
  assert('schema example has a low-risk low-severity layout-shift issue',
    issues.some(issue => issue['severity'] === 'low' && isLowRisk(issue, 0.3)
      && String(issue['message']).includes('layout shift')), JSON.stringify(issues));
}

function verifyReviewPrompt(): void {
  const harness = setupReviewHarness('wf-review-live-user-risk-', review);
  try {
    const { exitCode, output } = runReview(harness);
    assert('review command exits 0', exitCode === 0, output.slice(-600));
    const prompt = readReviewPrompt(harness, 1);
    verifyDefinition(prompt);
    verifyPhrases('estimation guidance', prompt, estimationPhrases);
    verifyPhrases('sub-agent guidance', prompt, subAgentPhrases);
    verifyPhrases('documentation rule', prompt, documentationRulePhrases);
    verifySchemaExample(prompt);
  } finally {
    cleanupReviewHarness(harness);
  }
}

const failMissingDist = (): never => {
  fail('dist/main.js must exist', 'Run `yarn build` first.');
  return process.exit(1);
};

function main(): void {
  console.log(colors.bold(colors.cyan('\n  Review risk live-user exposure — smoke test\n')));
  if (!fs.existsSync(distMainPath)) failMissingDist();
  verifyReviewPrompt();
  summarise(counts);
}

main();
