/**
 * Manual smoke test: skill-gate.sh additionally gates .vue edits behind frontend-design-nuxt and
 * .jsx/.tsx edits behind frontend-design-react
 *
 * Run: nr test:manual skill-gate-frontend-design-gate.smoke
 *
 * Verifies:
 *   1. with the two universal skills marked, a .vue edit is denied naming only frontend-design-nuxt
 *   2. with nothing marked, a .vue edit deny reason names all three skills
 *   3. .ts/.py edits never require a frontend skill
 *   4. marking frontend-design-nuxt creates a marker and unlocks a .vue edit
 *   5. with the universal skills marked, a .tsx/.jsx edit is denied naming only frontend-design-react until marked
 *   6. .md and /private/tmp paths stay exempt, and WF_MANAGED_SESSION=1 bypasses the gate
 */
import * as path from 'node:path';
import chalk from 'chalk';
import { createReporter, summarise } from './support/reporter';
import {
  createFakeHome as createMockHome,
  listEntries,
  removeFakeHome,
} from './support/skills-sync-harness';
import { editCheckInput, isSilentPass, runGate, skillMarkInput } from './support/skill-gate-harness';

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const SESSION_ID = 'smoke-frontend-session';
const UNMARKED_SESSION_ID = 'smoke-unmarked-session';
const FRONTEND_SKILL = 'frontend-design-nuxt';
const REACT_SKILL = 'frontend-design-react';
const UNIVERSAL_SKILLS = ['coding-style', 'test-driven-development'];
const TYPESCRIPT_SKILL = 'typescript';

const denyReason = (stdout: string): string | undefined => {
  try {
    const parsed = JSON.parse(stdout) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    return parsed.hookSpecificOutput?.permissionDecision === 'deny'
      ? parsed.hookSpecificOutput.permissionDecisionReason
      : undefined;
  } catch {
    return undefined;
  }
};

const checkEdit = (gateEnv: NodeJS.ProcessEnv, filePath: string) =>
  runGate('check', { input: editCheckInput(SESSION_ID, filePath), env: gateEnv });

const markSkill = (gateEnv: NodeJS.ProcessEnv, skill: string): void => {
  runGate('mark', { input: skillMarkInput(SESSION_ID, skill), env: gateEnv });
};

const checkUnmarkedEdit = (gateEnv: NodeJS.ProcessEnv, filePath: string) =>
  runGate('check', { input: editCheckInput(UNMARKED_SESSION_ID, filePath), env: gateEnv });

const checkAllThreeNamedWhenNothingMarked = (gateEnv: NodeJS.ProcessEnv): void => {
  console.log(chalk.bold('\nTest 2: unmarked .vue edit names all three skills'));
  const reason = denyReason(checkUnmarkedEdit(gateEnv, '/x/src/a.vue').stdout) ?? '';
  for (const skill of [...UNIVERSAL_SKILLS, FRONTEND_SKILL]) {
    assert(`deny reason names ${skill}`, reason.includes(skill), reason);
  }
  for (const filePath of ['/x/src/a.ts', '/x/src/a.tsx', '/x/src/a.jsx', '/x/src/a.py']) {
    const nonFrontendReason = denyReason(checkUnmarkedEdit(gateEnv, filePath).stdout) ?? '';
    assert(
      `${path.extname(filePath)} deny reason never names frontend-design-nuxt`,
      nonFrontendReason.length > 0 && !nonFrontendReason.includes(FRONTEND_SKILL),
      nonFrontendReason,
    );
  }
};

const checkFrontendDeniedWithUniversalMarked = (gateEnv: NodeJS.ProcessEnv): void => {
  console.log(chalk.bold('Test 1: frontend edits need frontend-design-nuxt'));
  for (const skill of [...UNIVERSAL_SKILLS, TYPESCRIPT_SKILL]) {
    markSkill(gateEnv, skill);
  }
  for (const filePath of ['/x/src/a.vue']) {
    const reason = denyReason(checkEdit(gateEnv, filePath).stdout);
    assert(`${path.extname(filePath)} edit is denied`, reason !== undefined, reason);
    assert(`${path.extname(filePath)} reason names frontend-design-nuxt`, (reason ?? '').includes(FRONTEND_SKILL), reason);
    for (const skill of UNIVERSAL_SKILLS) {
      assert(`${path.extname(filePath)} reason omits ${skill}`, !(reason ?? '').includes(skill), reason);
    }
  }
};

const checkNonFrontendUnaffected = (gateEnv: NodeJS.ProcessEnv): void => {
  console.log(chalk.bold('\nTest 3: non-frontend edits do not need frontend-design-nuxt'));
  for (const filePath of ['/x/src/a.ts', '/x/src/a.py']) {
    const result = checkEdit(gateEnv, filePath);
    assert(`${path.extname(filePath)} edit passes silently`, isSilentPass(result), result.stdout + result.stderr);
  }
};

const checkMarkingUnlocks = (gateEnv: NodeJS.ProcessEnv, markerDir: string): void => {
  console.log(chalk.bold('\nTest 4: marking frontend-design-nuxt unlocks .vue'));
  assert('three markers before', listEntries(markerDir).length === 3, listEntries(markerDir).join(', '));
  markSkill(gateEnv, FRONTEND_SKILL);
  assert('four markers after', listEntries(markerDir).length === 4, listEntries(markerDir).join(', '));
  const result = checkEdit(gateEnv, '/x/src/a.vue');
  assert('.vue edit passes silently', isSilentPass(result), result.stdout + result.stderr);
};

const checkReactDeniedUntilMarked = (gateEnv: NodeJS.ProcessEnv): void => {
  console.log(chalk.bold('\nTest 5: .tsx and .jsx edits need frontend-design-react'));
  for (const filePath of ['/x/src/a.tsx', '/x/src/a.jsx']) {
    const reason = denyReason(checkEdit(gateEnv, filePath).stdout);
    assert(`${path.extname(filePath)} edit is denied`, reason !== undefined, reason);
    assert(`${path.extname(filePath)} reason names ${REACT_SKILL}`, (reason ?? '').includes(REACT_SKILL), reason);
    assert(`${path.extname(filePath)} reason omits ${FRONTEND_SKILL}`, !(reason ?? '').includes(FRONTEND_SKILL), reason);
  }
  markSkill(gateEnv, REACT_SKILL);
  for (const filePath of ['/x/src/a.tsx', '/x/src/a.jsx']) {
    const result = checkEdit(gateEnv, filePath);
    assert(`${path.extname(filePath)} edit passes once marked`, isSilentPass(result), result.stdout + result.stderr);
  }
};

const checkExemptions = (gateEnv: NodeJS.ProcessEnv): void => {
  console.log(chalk.bold('\nTest 6: exemptions'));
  const markdown = runGate('check', { input: editCheckInput('other-session', '/x/README.md'), env: gateEnv });
  assert('.md passes silently', isSilentPass(markdown), markdown.stdout + markdown.stderr);
  const temp = runGate('check', { input: editCheckInput('other-session', '/private/tmp/x/a.vue'), env: gateEnv });
  assert('/private/tmp .vue passes silently', isSilentPass(temp), temp.stdout + temp.stderr);
  const managed = runGate('check', {
    input: editCheckInput('other-session', '/x/src/a.vue'),
    env: { ...gateEnv, WF_MANAGED_SESSION: '1' },
  });
  assert('WF_MANAGED_SESSION=1 passes silently', isSilentPass(managed), managed.stdout + managed.stderr);
};

const runChecks = (home: string): void => {
  const gateEnv = { HOME: home, WF_MANAGED_SESSION: '' };
  const markerDir = path.join(home, '.claude', 'skill-gate-markers');
  checkFrontendDeniedWithUniversalMarked(gateEnv);
  checkAllThreeNamedWhenNothingMarked(gateEnv);
  checkNonFrontendUnaffected(gateEnv);
  checkMarkingUnlocks(gateEnv, markerDir);
  checkReactDeniedUntilMarked(gateEnv);
  checkExemptions(gateEnv);
};

const main = (): void => {
  console.log(chalk.bold.cyan('\n  skill-gate frontend-design-nuxt gate smoke test\n'));
  const home = createMockHome();
  try {
    runChecks(home);
  } finally {
    removeFakeHome(home);
  }
  summarise(counts);
};

main();
