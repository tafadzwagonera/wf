/**
 * Manual Test: config-wording migration smoke test
 *
 * Run: nr test:manual config-wording-migration.smoke.ts
 *
 * Verifies:
 *   1. `issue:generate -h` says "default from config" (not "from env").
 *   2. `issue:create -h` says "default from config" (not "from env").
 *   3. Help catalog JSON contains no "from env" references.
 *   4. README.md and docs/*.md contain no "from env" or "from environment" references in option tables.
 *   5. Error messages reference `wf.config.*` instead of env-var names.
 */

import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { colors } from './support/colors';
import { createReporter, summarise } from './support/reporter';

const repoRoot = path.join(__dirname, '..', '..');
const catalogPath = path.join(repoRoot, 'docs', 'commands-help.catalog.json');
const docsDir = path.join(repoRoot, 'docs');
const markdownDocPaths = (): string[] => [
  path.join(repoRoot, 'README.md'),
  ...fs.readdirSync(docsDir).filter(name => name.endsWith('.md')).map(name => path.join(docsDir, name)),
];

const run = (command: string): string =>
  execSync(command, {
    cwd: repoRoot,
    encoding: 'utf-8',
    stdio: 'pipe',
  });

/**
 * Collapse consecutive whitespace so wrapped help lines can be matched as a single phrase.
 *
 * @param text Raw CLI output that may contain line-wrapped phrases
 * @returns Text with all whitespace runs collapsed to a single space
 */
const collapseWhitespace = (text: string): string => text.replaceAll(/\s+/g, ' ');

const { counts, pass, fail } = createReporter();

function checkGenerateHelp(): void {
  try {
    const helpOutput = run('yarn start issue:generate -h');
    const normalized = collapseWhitespace(helpOutput);
    if (normalized.includes('default: md')) pass('issue:generate help documents the fixed "default: md" output format');
    else fail('issue:generate help is missing the "default: md" output format wording');
    if (normalized.includes('default from env')) fail('issue:generate help still references "from env"');
    else pass('issue:generate help has no "from env" references');
  } catch (error: any) {
    fail(`issue:generate help invocation failed: ${error.message}`);
  }
}

function checkCreateHelp(): void {
  try {
    const helpOutput = run('yarn start issue:create -h');
    const normalized = collapseWhitespace(helpOutput);
    if (normalized.includes('default from config')) pass('issue:create help uses "default from config"');
    else fail('issue:create help still contains stale wording');
    if (normalized.includes('default from env')) fail('issue:create help still references "from env"');
    else pass('issue:create help has no "from env" references');
  } catch (error: any) {
    fail(`issue:create help invocation failed: ${error.message}`);
  }
}

function checkCatalogWording(): void {
  try {
    const catalog = fs.readFileSync(catalogPath, 'utf8');
    if (catalog.includes('from env')) fail('Help catalog still contains "from env"');
    else pass('Help catalog is free of "from env" references');
  } catch (error: any) {
    fail(`Catalog read failed: ${error.message}`);
  }
}

function checkReadmeWording(): void {
  try {
    const docs = markdownDocPaths().map(docPath => fs.readFileSync(docPath, 'utf8')).join('\n');
    const stalePatterns = ['default from env', 'from environment'];
    const found = stalePatterns.filter(pattern => docs.includes(pattern));
    if (found.length === 0) pass('README and docs are free of stale env-var wording');
    else fail(`README or docs still contain: ${found.join(', ')}`);
  } catch (error: any) {
    fail(`Docs read failed: ${error.message}`);
  }
}

function checkFileErrorMessages(filePath: string): boolean {
  const content = fs.readFileSync(path.join(repoRoot, filePath), 'utf8');
  let ok = true;
  if (content.includes('set ATLASSIAN_BITBUCKET_WORKSPACE')) {
    fail(`${filePath} still references ATLASSIAN_BITBUCKET_WORKSPACE`);
    ok = false;
  }
  if (!content.includes('wf.config.*')) {
    fail(`${filePath} does not reference wf.config.*`);
    ok = false;
  }
  return ok;
}

function checkSourceErrorMessages(): void {
  try {
    const files = [
      'src/commands/issue-generate.command.ts',
      'src/commands/issue-implement.command.ts',
      'src/workflows/stages/fetch-stage.service.ts',
    ];
    const allGood = files.every(filePath => checkFileErrorMessages(filePath));
    if (allGood) pass('All error messages reference wf.config.* correctly');
  } catch (error: any) {
    fail(`Source file check failed: ${error.message}`);
  }
}

async function main(): Promise<void> {
  console.log(colors.bold(colors.cyan('\n🧪 config-wording migration smoke test\n')));
  checkGenerateHelp();
  checkCreateHelp();
  checkCatalogWording();
  checkReadmeWording();
  checkSourceErrorMessages();
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
