/**
 * Manual smoke test: the SEA binary embeds assess-review-issue SKILL.md as skills/assess-review-issue/SKILL.md
 *
 * Run: nr test:manual sea-binary-embeds-assess-review-issue-skill.smoke
 * Precondition: yarn build:sea
 *
 * Verifies:
 *   1. the binary exists (otherwise the test fails and asks for yarn build:sea)
 *   2. sea-config.json maps skills/assess-review-issue/SKILL.md to src/skills/content/assess-review-issue/SKILL.md
 *   3. the skills/* asset keys equal the set of src/skills/content dirs that hold a SKILL.md
 *   4. the built binary contains the bytes of `name: assess-review-issue` and the skill description
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import { createReporter, summarise } from './support/reporter';
import { assertSeaBinaryBuilt, projectRoot, seaBinaryPath } from './support/sea-binary-harness';

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const SKILL_ID = 'assess-review-issue';
const ASSET_KEY = `skills/${SKILL_ID}/SKILL.md`;
const EXPECTED_SOURCE = `src/skills/content/${SKILL_ID}/SKILL.md`;
const SEA_CONFIG_PATH = path.join(projectRoot, 'scripts', 'sea', 'sea-config.json');
const CONTENT_DIR = path.join(projectRoot, 'src', 'skills', 'content');
const DESCRIPTION_PREFIX = "Decide whether a reviewer's comment, given as a screenshot";

const readAssets = (): Record<string, string> =>
  (JSON.parse(fs.readFileSync(SEA_CONFIG_PATH, 'utf8')) as { assets: Record<string, string> }).assets;

const checkAssetMapEntry = (assets: Record<string, string>): void => {
  console.log(colors.bold('\nTest 2: sea-config.json entry'));
  assert(`${ASSET_KEY} maps to ${EXPECTED_SOURCE}`, assets[ASSET_KEY] === EXPECTED_SOURCE, `got ${assets[ASSET_KEY]}`);
};

const checkAssetKeysMatchContentDirs = (assets: Record<string, string>): void => {
  console.log(colors.bold('\nTest 3: skills/* asset keys match content dirs'));
  const embeddedIds = Object.keys(assets)
    .filter(key => key.startsWith('skills/'))
    .map(key => key.split('/')[1]);
  const contentIds = fs.readdirSync(CONTENT_DIR)
    .filter(id => fs.existsSync(path.join(CONTENT_DIR, id, 'SKILL.md')));
  const missing = contentIds.filter(id => !embeddedIds.includes(id));
  const extra = embeddedIds.filter(id => !contentIds.includes(id));
  assert('no content dir missing from asset map', missing.length === 0, `missing: ${missing.join(', ')}`);
  assert('no asset without a content dir', extra.length === 0, `extra: ${extra.join(', ')}`);
};

const checkBinaryEmbedsSkill = (): void => {
  console.log(colors.bold('\nTest 4: binary contains the skill bytes'));
  const binary = fs.readFileSync(seaBinaryPath);
  const nameNeedle = Buffer.from(`name: ${SKILL_ID}`, 'utf8');
  const descriptionNeedle = Buffer.from(DESCRIPTION_PREFIX, 'utf8');
  assert(`binary contains "name: ${SKILL_ID}"`, binary.includes(nameNeedle), `searched ${seaBinaryPath}`);
  assert('binary contains the skill description', binary.includes(descriptionNeedle), `searched ${seaBinaryPath}`);
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  SEA binary embeds assess-review-issue skill\n')));
  console.log(colors.bold('Test 1: binary present'));
  assertSeaBinaryBuilt();
  pass(`binary present at ${seaBinaryPath}`);
  const assets = readAssets();
  checkAssetMapEntry(assets);
  checkAssetKeysMatchContentDirs(assets);
  checkBinaryEmbedsSkill();
  summarise(counts);
};

main();
