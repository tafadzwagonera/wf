/**
 * Manual Test: issue:generate output piped to issue:create --dry-run keeps real structure (live AI)
 *
 * Run: nr test:manual issue-generate-literal-newlines-live.smoke
 * Docker: docker compose run --rm -T --entrypoint yarn wf test:manual issue-generate-literal-newlines-live.smoke
 *
 * Verifies:
 *   1. issue:generate -s and issue:create --dry-run both exit 0
 *   2. Generated stdout has no literal backslash-n outside fenced code blocks
 *   3. The dry-run Formatting Summary reports at least 3 headings and 1 bullet list
 *   4. The dry-run reports no suspicious raw markers
 *   5. The Ticket Preview shows "### Summary" on its own line
 *
 * Calls a real AI provider. Skips when ANTHROPIC_API_KEY and OPENAI_API_KEY are both unset.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { spawnSync } from 'node:child_process';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const REPO_ROOT = path.join(__dirname, '../..');
const DIST_MAIN = path.join(REPO_ROOT, 'dist/main.js');

const SPEC = [
  '# Rename the Country filter',
  '',
  'The Stories listing has a Country filter. Rename it to "Home Country" and show it as a quick dropdown',
  'outside the filter panel. Rename the "Filters" button to "All Filters". Follow the Search page pattern.',
  'Existing query parameters must not change.',
].join('\n');

const runCli = (args: string[], input?: string): { status: number | null; stdout: string; output: string } => {
  const result = spawnSync(process.execPath, [DIST_MAIN, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    input,
    stdio: 'pipe',
    maxBuffer: 20 * 1024 * 1024,
  });
  const stdout = stripVTControlCharacters(result.stdout ?? '');
  return { status: result.status, stdout, output: stdout + stripVTControlCharacters(result.stderr ?? '') };
};

const outsideCodeBlocks = (text: string): string =>
  text.split('```').filter((_segment, index) => index % 2 === 0).join('\n');

const hasAiCredentials = (): boolean => Boolean(process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY);

const readCount = (preview: string, label: string): number =>
  Number(new RegExp(String.raw`${label}:\s+(\d+)`).exec(preview)?.[1] ?? -1);

function checkExitCodes(generate: { status: number | null }, create: { status: number | null }): void {
  if (generate.status === 0 && create.status === 0) {
    pass('issue:generate -s and issue:create --dry-run both exit 0');
    return;
  }
  fail('a command exited non-zero', `generate=${generate.status} create=${create.status}`);
}

function checkNoLiteralEscapes(generatedStdout: string): void {
  const flagged = outsideCodeBlocks(generatedStdout).includes(String.raw`\n`);
  if (flagged) fail('generated stdout contains literal backslash-n outside code blocks', generatedStdout.slice(0, 300));
  else pass('generated stdout has no literal backslash-n outside code blocks');
}

function checkFormattingSummary(preview: string): void {
  const headings = readCount(preview, 'Headings');
  const bulletLists = readCount(preview, 'Bullet lists');
  if (headings >= 3 && bulletLists >= 1) pass(`Formatting Summary: ${headings} headings, ${bulletLists} bullet lists`);
  else fail('Formatting Summary shows too little structure', `headings=${headings} bulletLists=${bulletLists}`);

  if (preview.includes('Suspicious raw markers: none')) pass('no suspicious raw markers reported');
  else fail('suspicious raw markers reported', preview.slice(0, 400));

  if (/^\s+### Summary$/m.test(preview)) pass('Ticket Preview shows "### Summary" on its own line');
  else fail('Ticket Preview does not show "### Summary" on its own line', preview.slice(0, 400));
}

function runScenario(): void {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-generate-newlines-'));
  try {
    const specPath = path.join(tmpDir, 'spec.md');
    fs.writeFileSync(specPath, SPEC);

    const generate = runCli(['issue:generate', specPath, '-s']);
    const create = runCli(['issue:create', '--dry-run', '--ticket-project', 'PROJ'], generate.stdout);

    checkExitCodes(generate, create);
    checkNoLiteralEscapes(generate.stdout);
    checkFormattingSummary(create.output);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function main(): void {
  console.log('\n issue:generate -> issue:create --dry-run structure (live AI)\n');
  if (!fs.existsSync(DIST_MAIN)) throw new Error('dist/main.js must exist. Run `nest build` first.');
  if (!hasAiCredentials()) {
    console.log('  SKIP  no ANTHROPIC_API_KEY or OPENAI_API_KEY set');
    return;
  }
  runScenario();
  summarise(counts);
}

main();
