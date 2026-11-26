/**
 * Manual smoke test: issue:create validation gate through the compiled CLI
 *
 * Run: nr test:manual issue-create-live-validation-gate.smoke
 * Docker: docker compose run --rm -T --entrypoint yarn wf test:manual issue-create-live-validation-gate.smoke
 */
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';

const DIST_MAIN = path.join(__dirname, '../../dist/main.js');

const runIssueCreate = (artifactPath: string): { status: number | null; output: string } => {
  const result = spawnSync(
    process.execPath,
    [DIST_MAIN, 'issue:create', artifactPath, '--tracker', 'jira', '--ticket-project', 'TEST'],
    {
      cwd: path.join(__dirname, '../..'),
      encoding: 'utf-8',
      stdio: 'pipe',
    }
  );

  return {
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  };
};

const toRunResult = (result: SpawnSyncReturns<string>): { status: number | null; output: string } => ({
  status: result.status,
  output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
});

const runIssueCreateFromStdin = (
  input: string,
  extraArgs: string[] = []
): { status: number | null; output: string } =>
  toRunResult(
    spawnSync(
      process.execPath,
      [DIST_MAIN, 'issue:create', '--tracker', 'jira', '--ticket-project', 'TEST', ...extraArgs],
      { cwd: path.join(__dirname, '../..'), encoding: 'utf-8', input, stdio: 'pipe' }
    )
  );

const ticketWithDescription = (description: string): string =>
  ['# Escaped line breaks', '', '**Type:** task', '**Priority:** medium', '', '## Description', '', description]
    .join('\n');

const LITERAL_ESCAPE_ERROR = 'Jira payload formatting check failed: literal "\\n" escape found in text node';

function writeSuspiciousArtifact(filePath: string): void {
  fs.writeFileSync(
    filePath,
    [
      '# Suspicious marker ticket',
      '',
      '**Type:** story',
      '**Priority:** medium',
      '',
      '## Description',
      'raw {code} marker found in text node',
    ].join('\n')
  );
}

const EMPTY_AFTER_STRIP_CONTENT = [
  '# Empty after strip',
  '',
  '**Type:** story',
  '**Priority:** medium',
  '',
  '## Description',
  '### Unit Test Scope',
  '- DTO validation covers required fields.',
  '',
  '#### Dependencies',
  '- service-auth v2',
  '',
  '### Affected Repositories',
  '- service-a',
  '',
  '#### References',
  '- https://example.com/doc',
].join('\n');

function writeEmptyAfterStripArtifact(filePath: string): void {
  fs.writeFileSync(filePath, EMPTY_AFTER_STRIP_CONTENT);
}

function checkSuspiciousArtifact(artifactPath: string): void {
  const suspicious = runIssueCreate(artifactPath);
  assert.notStrictEqual(suspicious.status, 0, 'suspicious Jira artifact should fail before create');
  assert(
    suspicious.output.includes('Jira payload formatting check failed: raw {code} marker found in text node'),
    `unexpected suspicious-artifact output:\n${suspicious.output}`
  );
  console.log('  PASS: suspicious Jira payload is rejected before create');
}

function checkEmptyArtifact(artifactPath: string): void {
  const empty = runIssueCreate(artifactPath);
  assert.notStrictEqual(empty.status, 0, 'empty-after-strip artifact should fail before create');
  assert(
    empty.output.includes('Ticket description is empty after removing internal-only sections.'),
    `unexpected empty-artifact output:\n${empty.output}`
  );
  console.log('  PASS: empty Jira description is rejected before create');
}

function checkLiteralEscapes(): void {
  const escaped = runIssueCreateFromStdin(
    ticketWithDescription(String.raw`## Description\n### Summary\nText\n- item`)
  );
  assert.strictEqual(escaped.status, 1, `literal-escape ticket should exit 1:\n${escaped.output}`);
  assert(escaped.output.includes(LITERAL_ESCAPE_ERROR), `unexpected literal-escape output:\n${escaped.output}`);
  assert(!escaped.output.includes('Ticket created successfully'), 'literal-escape ticket must not be created');
  console.log('  PASS: description with literal backslash-n escapes is rejected before create');
}

function checkEscapeInsideCodeBlock(): void {
  const codeBlockTicket = ticketWithDescription(
    ['### Summary', 'Logging fix.', '', '```ts', String.raw`console.log("a\nb");`, '```', '- item'].join('\n')
  );
  const preview = runIssueCreateFromStdin(codeBlockTicket, ['--dry-run']);
  assert.strictEqual(preview.status, 0, `code-block ticket dry run should exit 0:\n${preview.output}`);
  assert(!preview.output.includes(LITERAL_ESCAPE_ERROR), `code block was flagged:\n${preview.output}`);
  assert(preview.output.includes('Suspicious raw markers: none'), `unexpected markers:\n${preview.output}`);
  console.log('  PASS: literal backslash-n inside a code block is not flagged');
}

function runChecks(suspiciousArtifactPath: string, emptyArtifactPath: string): void {
  writeSuspiciousArtifact(suspiciousArtifactPath);
  writeEmptyAfterStripArtifact(emptyArtifactPath);
  checkSuspiciousArtifact(suspiciousArtifactPath);
  checkEmptyArtifact(emptyArtifactPath);
  checkLiteralEscapes();
  checkEscapeInsideCodeBlock();
  console.log('\nAll issue:create validation gate smoke checks passed.\n');
}

function main(): void {
  console.log('\nManual Test: issue:create live Jira validation gate\n');

  if (!fs.existsSync(DIST_MAIN)) {
    throw new Error('dist/main.js must exist before running this smoke test. Run `yarn build` first.');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-issue-create-gate-'));
  const suspiciousArtifactPath = path.join(tmpDir, 'suspicious.md');
  const emptyArtifactPath = path.join(tmpDir, 'empty-after-strip.md');

  try {
    runChecks(suspiciousArtifactPath, emptyArtifactPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
