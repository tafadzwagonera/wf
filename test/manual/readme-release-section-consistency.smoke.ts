/**
 * Manual Test: docs/release.md is a self-contained page, the README links to it and its yarn scripts exist
 *
 * Run: nr test:manual readme-release-section-consistency.smoke
 *
 * Verifies:
 *   1. docs/release.md has exactly one "# Release" heading and no "## Release" heading
 *   2. the five Release subsections are "##" headings in docs/release.md
 *   3. no heading deeper than "###" exists in docs/release.md
 *   4. the README Documentation index links to docs/release.md
 *   5. every `yarn <script>` in a code span or fence of docs/release.md exists in package.json
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { projectRoot } from './support/sea-binary-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const check = (condition: boolean, message: string, detail?: string): void => {
  if (condition) pass(message);
  else fail(message, detail);
};

const releaseSubsections = [
  'Release Types',
  'Tests',
  'Current Configuration',
  'Binary Installation',
  'Publishing a Release',
];

type Heading = { level: number; text: string; line: number };

const releaseLines = fs.readFileSync(path.join(projectRoot, 'docs', 'release.md'), 'utf-8').split('\n');
const readmeLines = fs.readFileSync(path.join(projectRoot, 'README.md'), 'utf-8').split('\n');
const packageScripts = (JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8')) as {
  scripts: Record<string, string>;
}).scripts;

const collectHeadings = (): Heading[] => {
  const headings: Heading[] = [];
  let inFence = false;
  for (const [index, line] of releaseLines.entries()) {
    if (line.startsWith('```')) inFence = !inFence;
    const match = inFence ? null : /^(#{1,6}) (.+)$/.exec(line);
    if (match) headings.push({ level: match[1].length, text: match[2].trim(), line: index });
  }
  return headings;
};

const checkHeadingLevels = (headings: Heading[]): void => {
  const titles = headings.filter(heading => heading.level === 1);
  const nestedReleases = headings.filter(heading => heading.level === 2 && heading.text === 'Release');
  check(titles.length === 1 && titles[0].text === 'Release' && nestedReleases.length === 0,
    'one "# Release" heading and no "## Release" heading', `# count ${titles.length}, ## Release count ${nestedReleases.length}`);
  const hasSubsection = (name: string): boolean =>
    headings.some(heading => heading.level === 2 && heading.text === name);
  const missing = releaseSubsections.filter(name => !hasSubsection(name));
  check(missing.length === 0, 'all five Release subsections are ## headings in docs/release.md', `missing: ${missing.join(', ')}`);
  const deeper = headings.filter(heading => heading.level >= 4).map(heading => heading.text);
  check(deeper.length === 0, 'no #### heading exists in docs/release.md', deeper.join(', '));
};

const checkReadmeIndexLink = (): void => {
  const linked = readmeLines.some(line => line.trimStart().startsWith('- [') && line.includes('](docs/release.md)'));
  check(linked, 'the README Documentation index links to docs/release.md');
};

const codeTextOf = (sectionLines: string[]): string => {
  const chunks: string[] = [];
  let inFence = false;
  for (const line of sectionLines) {
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence;
    } else if (inFence) {
      chunks.push(line);
    } else {
      chunks.push(...[...line.matchAll(/`([^`]+)`/g)].map(match => match[1]));
    }
  }
  return chunks.join('\n');
};

const namedYarnScripts = (codeText: string): Set<string> => {
  const tokens = codeText.split(/\s+/);
  const scripts = tokens.flatMap((token, index) => {
    const next = tokens[index + 1] ?? '';
    return token === 'yarn' && /^[a-z][\w:-]*$/.test(next) ? [next] : [];
  });
  return new Set(scripts);
};

const checkYarnScriptsExist = (): void => {
  const named = namedYarnScripts(codeTextOf(releaseLines));
  const missing = [...named].filter(script => !(script in packageScripts));
  check(named.size > 0 && missing.length === 0,
    `every yarn script named in docs/release.md exists (${[...named].join(', ')})`, `missing: ${missing.join(', ')}`);
};

const main = (): void => {
  console.log('\n docs/release.md\n');
  const headings = collectHeadings();
  checkHeadingLevels(headings);
  checkReadmeIndexLink();
  checkYarnScriptsExist();
  summarise(counts);
};

main();
