/**
 * Manual smoke test: a review started without session state still gives the resolution plan and implement
 * brand-new provider sessions, and loads every skill in full.
 *
 * Run (after `yarn build`): nr test:manual review-resolution-new-session-fresh-review.smoke
 *
 * Scenario: `node dist/main.js issue --action fix --custom-plan spec.md --repos repo --from review --to review
 * --no-branch` with `stages.plan.skills: ['writing-plans']` and `stages.implement.skills: ['coding-style']`,
 * driven through a PTY with a fake `claude` that records every spawn's argv and prompt. The review reports one
 * error and "Resolve all the issues" is selected. Prompts are located by role because the review stage spawns extra
 * epilogue and commit-description calls.
 *
 * Verify:
 *   1. The resolution plan (first plan-role prompt) carries neither `--resume` nor `--fork-session`.
 *   2. The resolution plan carries the full `## Skill: writing-plans` section, no `already loaded` text and no
 *      loaded-skill reminder.
 *   3. The spawn right after the resolution plan is the resolution implement; it carries neither `--resume` nor
 *      `--fork-session`, carries the full `## Skill: coding-style` section, and has no `already loaded` text or
 *      loaded-skill reminder.
 *   4. The PTY output never prints `already loaded in session, skipping`.
 *   5. The command exits 0.
 *
 * Wire up: support/review-resolution-harness.ts (temp git repo, fake `claude`, isolated HOME, PTY driver).
 * Requires `yarn build`. Teardown: the harness temp root is removed.
 */
import {
  buildImplementResponse,
  buildResolutionPlanResponse,
  buildReviewResponse,
  cleanupResolutionHarness,
  describeSpawnPrompt,
  hasNoLoadedSkillText,
  listSpawnPrompts,
  loadSkillSections,
  resolutionErrorIssue,
  runIssueInPty,
  setupResolutionHarness,
  startsNewSession,
  type SpawnPrompt,
} from './support/review-resolution-harness';
import type { SkillSections } from './support/review-resolution-harness';
import { createReporter, summarise } from './support/reporter';
import { restoreEnv, withEnv } from '../../src/common/testing/env';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  (condition ? pass(label) : fail(label, detail));

const steps = [
  { name: 'anchor', waitFor: 'anchor repository', send: 'y\r' },
  { name: 'session', waitFor: 'Start a new session', send: '\r' },
  { name: 'resolve', waitFor: 'Resolve all the issues', send: '\r' },
];

const assertPrompts = (prompts: SpawnPrompt[], sections: SkillSections): void => {
  const resolutionPlan = prompts.find(prompt => prompt.role === 'plan');
  const resolutionImplement = resolutionPlan && prompts.find(prompt => prompt.spawn === resolutionPlan.spawn + 1);
  assert('resolution plan starts a new session', startsNewSession(resolutionPlan), describeSpawnPrompt(resolutionPlan));
  assert('resolution plan loads the full writing-plans skill', resolutionPlan?.text.includes(sections.plan) ?? false);
  assert('resolution plan has no loaded-skill text', hasNoLoadedSkillText(resolutionPlan));
  assert('resolution implement starts a new session',
    resolutionImplement?.role === 'implement' && startsNewSession(resolutionImplement), describeSpawnPrompt(resolutionImplement));
  assert('resolution implement loads the full coding-style skill',
    resolutionImplement?.text.includes(sections.implement) ?? false);
  assert('resolution implement has no loaded-skill text', hasNoLoadedSkillText(resolutionImplement));
};

const setupHarness = () => setupResolutionHarness('wf-review-resolution-fresh-', {
  review: [buildReviewResponse([resolutionErrorIssue]), buildReviewResponse([])],
  plan: [buildResolutionPlanResponse()],
  implement: [buildImplementResponse()],
}, { planSkills: ['writing-plans'], implementSkills: ['coding-style'] });

const runScenario = (harness: ReturnType<typeof setupHarness>, sections: SkillSections): void => {
  const result = runIssueInPty(harness, steps);
  assert('command exits 0', result.exitCode === 0,
    `exit ${result.exitCode} ${result.failure ?? ''}\n${result.output.slice(-1500)}`);
  assert('no skip line printed', !result.output.includes('already loaded in session, skipping'));
  assertPrompts(listSpawnPrompts(harness), sections);
};

const main = async (): Promise<void> => {
  console.log('\n review resolution starts new sessions after a fresh review\n');
  withEnv({ NO_COLOR: '1' });
  const sections = await loadSkillSections();
  const harness = setupHarness();
  try {
    runScenario(harness, sections);
  } finally {
    cleanupResolutionHarness(harness);
    restoreEnv();
  }
  summarise(counts);
};

main().catch(err => {
  console.error(err);
  process.exit(1);
});
