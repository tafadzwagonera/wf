/**
 * Manual smoke test: skill-gate.sh gates stack edits (nestjs, express, nuxt, typeorm, serverless, ecs)
 *
 * Run: nr test:manual skill-gate-stack-gate.smoke
 *
 * Verifies:
 *   1. a .ts edit in a package depending on @nestjs/core is denied naming nestjs until it is marked
 *      (a .ts edit in a package depending on nuxt is likewise denied naming nuxt)
 *   2. the manifest lookup stops at the nearest package.json (a nested package without the dependency is not gated)
 *   3. *.entity.ts, migrations/*.ts, serverless.yml, template.yaml, Dockerfile and task-definition.json are gated
 *   4. a repo without the stack dependencies is not gated, and an unreadable package.json fails open
 *   5. a change set containing both .js and .ts files is denied naming express until it is marked
 *   6. /private/tmp paths and WF_MANAGED_SESSION=1 bypass the stack gates
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { colors } from './support/colors';
import { createReporter, summarise } from './support/reporter';
import { createFakeHome, removeFakeHome } from './support/skills-sync-harness';
import { editCheckInput, isSilentPass, runGate, skillMarkInput } from './support/skill-gate-harness';

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const SESSION_ID = 'smoke-stack-session';
const BASE_SKILLS = ['coding-style', 'test-driven-development', 'typescript'];

const denyReason = (stdout: string): string => {
  try {
    const parsed = JSON.parse(stdout) as { hookSpecificOutput?: { permissionDecisionReason?: string } };
    return parsed.hookSpecificOutput?.permissionDecisionReason ?? '';
  } catch {
    return '';
  }
};

const writeFile = (filePath: string, content = ''): void => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
};

const writeManifest = (dir: string, dependencies: Record<string, string>): void => {
  writeFile(path.join(dir, 'package.json'), JSON.stringify({ dependencies }));
};

const checkEdit = (gateEnv: NodeJS.ProcessEnv, filePath: string) =>
  runGate('check', { input: editCheckInput(SESSION_ID, filePath), env: gateEnv });

const markSkill = (gateEnv: NodeJS.ProcessEnv, skill: string): void => {
  runGate('mark', { input: skillMarkInput(SESSION_ID, skill), env: gateEnv });
};

const assertDeniedNaming = (gateEnv: NodeJS.ProcessEnv, filePath: string, skill: string): void => {
  const reason = denyReason(checkEdit(gateEnv, filePath).stdout);
  assert(`${path.basename(filePath)} is denied naming ${skill}`, reason.includes(skill), reason);
};

const assertPasses = (label: string, gateEnv: NodeJS.ProcessEnv, filePath: string): void => {
  const result = checkEdit(gateEnv, filePath);
  assert(label, isSilentPass(result), result.stdout + result.stderr);
};

const checkNestGate = (gateEnv: NodeJS.ProcessEnv, root: string): void => {
  console.log(colors.bold('Test 1: nest edits need nestjs'));
  const file = path.join(root, 'nest-app', 'src', 'a.service.ts');
  assertDeniedNaming(gateEnv, file, 'nestjs');
  markSkill(gateEnv, 'nestjs');
  assertPasses('nest edit passes once nestjs is marked', gateEnv, file);
};

const checkNearestManifest = (gateEnv: NodeJS.ProcessEnv, root: string): void => {
  console.log(colors.bold('\nTest 2: lookup stops at the nearest package.json'));
  const nested = path.join(root, 'nest-app', 'packages', 'plain');
  writeManifest(nested, {});
  assertPasses('nested package without @nestjs/core is not gated', gateEnv, path.join(nested, 'src', 'a.ts'));
};

const fileKindCases: Array<[string, string]> = [
  ['plain/src/user.entity.ts', 'typeorm'],
  ['plain/src/migrations/1-init.ts', 'typeorm'],
  ['plain/serverless.yml', 'serverless'],
  ['plain/template.yaml', 'serverless'],
  ['plain/Dockerfile', 'ecs'],
  ['plain/Dockerfile.prod', 'ecs'],
  ['plain/task-definition.json', 'ecs'],
];

const dependencyCases: Array<[string, Record<string, string>, string]> = [
  ['typeorm-app', { typeorm: '^0.3.0' }, 'typeorm'],
  ['express-app', { express: '^5.0.0' }, 'express'],
  ['nuxt-app', { nuxt: '^4.0.0' }, 'nuxt'],
];

const checkFileKinds = (gateEnv: NodeJS.ProcessEnv, root: string): void => {
  console.log(colors.bold('\nTest 3: file kinds and dependencies'));
  for (const [relative, skill] of fileKindCases) {
    assertDeniedNaming(gateEnv, path.join(root, relative), skill);
  }
  for (const [dir, dependencies, skill] of dependencyCases) {
    writeManifest(path.join(root, dir), dependencies);
    assertDeniedNaming(gateEnv, path.join(root, dir, 'src', 'a.ts'), skill);
  }
};

const checkUnrelatedAndFailOpen = (gateEnv: NodeJS.ProcessEnv, root: string): void => {
  console.log(colors.bold('\nTest 4: unrelated repos and unreadable manifests'));
  writeManifest(path.join(root, 'other'), { lodash: '^4.0.0' });
  assertPasses('Dockerfile.md is not gated', gateEnv, path.join(root, 'plain', 'Dockerfile.md'));
  assertPasses('repo without stack dependencies is not gated', gateEnv, path.join(root, 'other', 'src', 'a.ts'));
  writeFile(path.join(root, 'broken', 'package.json'), '{not json');
  assertPasses('unreadable package.json fails open', gateEnv, path.join(root, 'broken', 'src', 'a.ts'));
};

const checkExemptions = (gateEnv: NodeJS.ProcessEnv, root: string): void => {
  console.log(colors.bold('\nTest 7: exemptions'));
  assertPasses('/private/tmp Dockerfile passes silently', gateEnv, '/private/tmp/x/Dockerfile');
  const managed = runGate('check', {
    input: editCheckInput('other-session', path.join(root, 'plain', 'Dockerfile')),
    env: { ...gateEnv, WF_MANAGED_SESSION: '1' },
  });
  assert('WF_MANAGED_SESSION=1 passes silently', isSilentPass(managed), managed.stdout + managed.stderr);
};

const checkMixedJsTsChanges = (gateEnv: NodeJS.ProcessEnv, root: string): void => {
  console.log(colors.bold('\nTest 6: a change set with both .js and .ts files needs express'));
  const repo = path.join(root, 'mixed');
  writeManifest(repo, {});
  spawnSync('git', ['init', '-q'], { cwd: repo });
  assertPasses('a lone .ts change is not gated by express', gateEnv, path.join(repo, 'src', 'a.ts'));
  writeFile(path.join(repo, 'src', 'a.ts'));
  assertPasses('.ts and no .js in the changes is not gated', gateEnv, path.join(repo, 'src', 'a.ts'));
  writeFile(path.join(repo, 'src', 'b.js'));
  assertDeniedNaming(gateEnv, path.join(repo, 'src', 'a.ts'), 'express');
  assertDeniedNaming(gateEnv, path.join(repo, 'src', 'b.js'), 'express');
  markSkill(gateEnv, 'express');
  assertPasses('.ts edit passes once express is marked', gateEnv, path.join(repo, 'src', 'a.ts'));
  assertPasses('.js edit passes once express is marked', gateEnv, path.join(repo, 'src', 'b.js'));
};

const runChecks = (gateEnv: NodeJS.ProcessEnv, root: string): void => {
  writeManifest(path.join(root, 'nest-app'), { '@nestjs/core': '^11.0.0' });
  writeManifest(path.join(root, 'plain'), {});
  for (const skill of BASE_SKILLS) markSkill(gateEnv, skill);
  checkNestGate(gateEnv, root);
  checkNearestManifest(gateEnv, root);
  checkFileKinds(gateEnv, root);
  checkUnrelatedAndFailOpen(gateEnv, root);
  checkMixedJsTsChanges(gateEnv, root);
  checkExemptions(gateEnv, root);
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  skill-gate stack gate smoke test\n')));
  const home = createFakeHome();
  const root = fs.mkdtempSync(path.join(os.homedir(), '.wf-stack-gate-'));
  try {
    runChecks({ HOME: home, WF_MANAGED_SESSION: '' }, root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    removeFakeHome(home);
  }
  summarise(counts);
};

main();
