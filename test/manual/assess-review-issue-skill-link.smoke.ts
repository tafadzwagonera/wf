/**
 * Manual smoke test: `sync:skills` links assess-review-issue into both CLI skills dirs with usable frontmatter
 *
 * Run: nr test:manual assess-review-issue-skill-link.smoke
 *
 * Verifies:
 *   1. package.json sync:skills script matches the command this test spawns
 *   2. sync run exits 0 and logs `linked claude/assess-review-issue` and `linked codex/assess-review-issue`
 *   3. both CLI skills dirs hold a symlink resolving to src/skills/content/assess-review-issue
 *   4. SKILL.md read through each link starts with `---`, has `name: assess-review-issue`,
 *      and its description line mentions "screenshot"
 *   5. the frontmatter name equals the taxonomy key and the audience is claude and codex
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import { skillTaxonomy } from '../../src/skills/skill-taxonomy';
import { createReporter, summarise } from './support/reporter';
import {
  contentDir,
  createFakeHome,
  ensureSkillsDir,
  isSymlink,
  removeFakeHome,
  repoRoot,
  runSkillsSync,
} from './support/skills-sync-harness';

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const SKILL_ID = 'assess-review-issue';
const EXPECTED_SCRIPT_COMMAND = 'ts-node -r tsconfig-paths/register scripts/sync-interactive-skills.ts';
const clis = ['claude', 'codex'] as const;

const checkScriptDefinition = (): void => {
  console.log(colors.bold('Test 1: package.json script'));
  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert('sync:skills script matches spawned command', packageJson.scripts['sync:skills'] === EXPECTED_SCRIPT_COMMAND);
};

const checkSyncRun = (home: string): void => {
  console.log(colors.bold('\nTest 2: sync links the skill into both CLIs'));
  const result = runSkillsSync(home);
  assert('exits 0', result.status === 0, result.stderr);
  for (const cli of clis) {
    assert(`logs linked ${cli}/${SKILL_ID}`, result.stdout.includes(`linked ${cli}/${SKILL_ID}`), result.stdout);
  }
};

const checkLinks = (home: string): void => {
  console.log(colors.bold('\nTest 3: links resolve to repo content'));
  for (const cli of clis) {
    const destination = path.join(home, `.${cli}`, 'skills', SKILL_ID);
    const target = isSymlink(destination) ? fs.readlinkSync(destination) : undefined;
    assert(`${cli}/${SKILL_ID} is a symlink to repo content`, target === path.join(contentDir, SKILL_ID), `got ${target}`);
  }
};

const readFrontmatter = (content: string): Record<string, string> => {
  const match = /^---\n([\s\S]*?)\n---/.exec(content);
  const entries = (match?.[1] ?? '').split('\n').map(line => {
    const separator = line.indexOf(':');
    return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()] as const;
  });
  return Object.fromEntries(entries);
};

const checkFrontmatter = (home: string): void => {
  console.log(colors.bold('\nTest 4: SKILL.md frontmatter through each link'));
  for (const cli of clis) {
    const content = fs.readFileSync(path.join(home, `.${cli}`, 'skills', SKILL_ID, 'SKILL.md'), 'utf8');
    const frontmatter = readFrontmatter(content);
    const description = frontmatter.description ?? '';
    assert(`${cli}: starts with ---`, content.startsWith('---'));
    assert(`${cli}: name is ${SKILL_ID}`, frontmatter.name === SKILL_ID, `got ${frontmatter.name}`);
    assert(`${cli}: description mentions screenshot`, description.includes('screenshot'), description);
  }
};

const checkTaxonomyKeyMatchesName = (): void => {
  console.log(colors.bold('\nTest 5: taxonomy key equals frontmatter name'));
  const content = fs.readFileSync(path.join(contentDir, SKILL_ID, 'SKILL.md'), 'utf8');
  const audience = skillTaxonomy[SKILL_ID]?.interactive;
  assert('taxonomy declares the skill', SKILL_ID in skillTaxonomy);
  assert('frontmatter name equals taxonomy key', readFrontmatter(content).name === SKILL_ID);
  assert('audience is claude and codex', JSON.stringify(audience) === JSON.stringify(clis), `got ${JSON.stringify(audience)}`);
};

const createHomeWithSkillsDirs = (): string => {
  const home = createFakeHome();
  for (const cli of clis) ensureSkillsDir(home, cli);
  return home;
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  assess-review-issue skill link smoke test\n')));
  const home = createHomeWithSkillsDirs();
  try {
    checkScriptDefinition();
    checkSyncRun(home);
    checkLinks(home);
    checkFrontmatter(home);
    checkTaxonomyKeyMatchesName();
  } finally {
    removeFakeHome(home);
  }
  summarise(counts);
};

main();
