/**
 * Manual smoke test: "Resolve all the issues" starts brand-new provider sessions for the resolution plan and the
 * resolution implement, and loads every skill in full.
 *
 * Run (after `yarn build`): nr test:manual review-resolution-new-session.smoke
 *
 * Scenario: `node dist/main.js issue --action fix --custom-plan spec.md --repos repo --from plan --to review
 * --no-branch` driven through a PTY with a fake `claude` that records every spawn's argv and prompt. Plan loads
 * `writing-plans`, implement resumes the plan session and loads `coding-style`, review resumes the implement session
 * and reports one error. "Resolve all the issues" is selected. Prompts are located by role (plan, implement, review)
 * rather than spawn number because the review stage spawns extra epilogue and commit-description calls.
 *
 * Verify:
 *   1. The resolution plan (second plan-role prompt) carries neither `--resume` nor `--fork-session`.
 *   2. The resolution plan carries the full `## Skill: writing-plans` section, no `already loaded` text and no
 *      loaded-skill reminder.
 *   3. The spawn right after the resolution plan is the resolution implement; it carries neither `--resume` nor
 *      `--fork-session`.
 *   4. The resolution implement carries the full `## Skill: coding-style` section, no `already loaded` text and
 *      no loaded-skill reminder.
 *   5. The PTY output never prints `already loaded in session, skipping` after the menu answer.
 *   6. The command exits 0.
 *
 * Wire up: support/review-resolution-harness.ts (temp git repo, fake `claude`, isolated HOME, PTY driver) with
 * `fromStage: 'plan'` so no plan artifact is seeded. Requires `yarn build`. Teardown: the harness temp root is removed.
 */
import {
  buildImplementResponse,
  buildResolutionPlanResponse,
  buildReviewResponse,
  cleanupResolutionHarness,
  describeSpawnPrompt,
  hasNoLoadedSkillText,
  listSpawnPrompts,
  LOADED_SKILL_TEXT,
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
  { name: 'exitPlanMenu', waitFor: 'What would you like to do with the plan', send: '\u001B[B\r' },
  { name: 'implementSession', waitFor: 'Select provider session', send: '\r' },
  { name: 'pull', waitFor: 'Pull latest changes', send: 'n\r' },
  { name: 'reviewSession', waitFor: 'Select provider session', send: '\r' },
  { name: 'resolve', waitFor: 'Resolve all the issues', send: '\r' },
];

const assertResolutionPlan = (prompts: SpawnPrompt[], sections: SkillSections): SpawnPrompt | undefined => {
  const resolutionPlan = prompts.filter(prompt => prompt.role === 'plan')[1];
  assert('resolution plan starts a new session', startsNewSession(resolutionPlan), describeSpawnPrompt(resolutionPlan));
  assert('resolution plan loads the full writing-plans skill', resolutionPlan?.text.includes(sections.plan) ?? false);
  assert('resolution plan has no loaded-skill text', hasNoLoadedSkillText(resolutionPlan));
  return resolutionPlan;
};

const assertResolutionImplement = (
  prompts: SpawnPrompt[], resolutionPlan: SpawnPrompt | undefined, sections: SkillSections
): void => {
  const resolutionImplement = resolutionPlan && prompts.find(prompt => prompt.spawn === resolutionPlan.spawn + 1);
  assert('resolution implement starts a new session',
    resolutionImplement?.role === 'implement' && startsNewSession(resolutionImplement), describeSpawnPrompt(resolutionImplement));
  assert('resolution implement loads the full coding-style skill',
    resolutionImplement?.text.includes(sections.implement) ?? false);
  assert('resolution implement has no loaded-skill text', hasNoLoadedSkillText(resolutionImplement));
};

const setupHarness = () => setupResolutionHarness('wf-review-resolution-new-session-', {
  review: [buildReviewResponse([resolutionErrorIssue]), buildReviewResponse([])],
  plan: [buildResolutionPlanResponse(), buildResolutionPlanResponse()],
  implement: [buildImplementResponse(), buildImplementResponse()],
}, { planSkills: ['writing-plans'], implementSkills: ['coding-style'], fromStage: 'plan' });

const runScenario = (harness: ReturnType<typeof setupHarness>, sections: SkillSections): void => {
  const result = runIssueInPty(harness, steps);
  assert('command exits 0', result.exitCode === 0,
    `exit ${result.exitCode} ${result.failure ?? ''}\n${result.output.slice(-1500)}`);
  const prompts = listSpawnPrompts(harness);
  const [menuStart] = result.marks['resolve'] ?? [0];
  assert('no skip line printed after the menu answer', !result.output.slice(menuStart).includes(LOADED_SKILL_TEXT));
  assertResolutionImplement(prompts, assertResolutionPlan(prompts, sections), sections);
};

const main = async (): Promise<void> => {
  console.log('\n review resolution starts new sessions\n');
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
