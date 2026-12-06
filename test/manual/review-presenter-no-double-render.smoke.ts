/**
 * Manual smoke test: ReviewerAgent no longer renders reviews (no double render).
 *
 * After the ReviewPresenter extraction, ReviewerAgent.execute() no longer
 * injects or calls ReviewPresenter. Display responsibility lives solely in
 * the command layer (IssueCommand.printReviewStatus, IssueReviewCommand.displayReview).
 *
 * This test verifies:
 *   1. ReviewerAgent resolves without ReviewPresenter in its constructor
 *   2. IssueCommand.printReviewStatus renders exactly one review (not two)
 *   3. Silent mode prints only the artifact path
 *
 * Run:
 *   nr test:manual review-presenter-no-double-render.smoke.ts
 */

import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../src/app.module';
import { ReviewerAgent } from '../../src/agents/reviewer.agent';
import { ReviewPresenter } from '../../src/common/presentation/review-presenter.service';
import { IssueCommand } from '../../src/commands/issue.command';
import { colors } from './support/colors';
import { createReporter } from './support/reporter';
import type { Reporter } from './support/reporter';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';

function checkConstructor(a: ReviewerAgent, pass: (msg: string) => void, fail: (msg: string) => void): void {
  const src = Object.getPrototypeOf(a).constructor.toString();
  if (src.includes('reviewPresenter') || src.includes('ReviewPresenter')) fail('ReviewerAgent constructor still references ReviewPresenter');
  else pass('ReviewerAgent constructor has no ReviewPresenter reference');
}

function checkPresenterInstance(
  a: ReviewerAgent,
  pass: (msg: string) => void,
  fail: (msg: string, msg2: string) => void,
): void {
  const key = Object.keys(a).find(
    k => (a as unknown as Record<string, unknown>)[k] instanceof ReviewPresenter,
  );
  if (key) fail(`ReviewerAgent has ReviewPresenter instance on key "${key}"`, '');
  else pass('ReviewerAgent holds no ReviewPresenter instance');
}

function testAgent(a: ReviewerAgent, pass: (msg: string) => void, fail: any): void {
  checkConstructor(a, pass, fail);
  checkPresenterInstance(a, pass, fail);
}

function captureLog(fn: () => void): string[] {
  const captured: string[] = [];
  const orig = console.log;
  const originalWrite = process.stdout.write;
  console.log = (...args: unknown[]) => captured.push(args.map(String).join(' '));
  process.stdout.write = createCaptureWriter(captured);
  try {
    fn();
  } finally {
    console.log = orig;
    process.stdout.write = originalWrite;
  }
  return captured;
}

function createCaptureWriter(captured: string[]): typeof process.stdout.write {
  return ((chunk: string | Uint8Array) => {
    captured.push(chunk.toString());
    return true;
  }) as typeof process.stdout.write;
}

function checkSummaryCount(output: string, pass: any, fail: any): void {
  const cnt = output.split('UNIQUE_MARKER_SUMMARY').length - 1;
  if (cnt === 1) pass(`Summary rendered exactly once (found ${cnt})`);
  else fail(`Summary rendered ${cnt} times, expected 1`);
}

function checkApprovalCount(output: string, pass: any, fail: any): void {
  const cnt = output.split('Approval Status').length - 1;
  if (cnt === 1) pass(`Approval status rendered exactly once (found ${cnt})`);
  else fail(`Approval status rendered ${cnt} times, expected 1`);
}

function testRenderCount(cmd: IssueCommand, artifact: unknown, strip: any, pass: any, fail: any): void {
  const captured = captureLog(() => {
    (cmd as any).printReviewStatus(artifact, false);
  });
  const output = strip(captured.join('\n'));
  checkSummaryCount(output, pass, fail);
  checkApprovalCount(output, pass, fail);
}

function checkSilentOutput(out: string, expected: string, pass: any, fail: any): void {
  if (out === expected) pass('Silent mode outputs only the artifact path');
  else fail(`Silent mode output: "${out}", expected: "${expected}"`);
}

function testSilent(cmd: IssueCommand, artifact: unknown, pass: any, fail: any): void {
  const captured = captureLog(() => {
    (cmd as any).printReviewStatus(artifact, true);
  });
  const out = captured.join('\n').trim();
  const expected = (artifact as any).path;
  checkSilentOutput(out, expected, pass, fail);
  if (out.includes('Summary')) fail('Silent mode unexpectedly contains review content');
  else pass('Silent mode does not contain review content');
}

function runTest1(originalLog: typeof console.log, agent: ReviewerAgent, reporter: Reporter): void {
  originalLog(colors.bold(colors.cyan('Test 1: ReviewerAgent has no ReviewPresenter dependency')));
  const { pass, fail } = reporter;
  testAgent(agent, pass, fail);
}

function mkArtifact(): unknown {
  return {
    review: {
      summary: 'UNIQUE_MARKER_SUMMARY',
      issues: [{ severity: 'warning', message: 'test issue' }],
      suggestions: ['test suggestion'],
      approved: true,
    },
    path: '/tmp/.wf/test/review.md',
    approved: true,
  };
}

function runTest2(
  originalLog: any, command: IssueCommand, options: { stripAnsi: (s: string) => string; reporter: Reporter },
): void {
  originalLog(colors.bold(colors.cyan('\nTest 2: printReviewStatus renders exactly once (non-silent)')));
  const { pass, fail } = options.reporter;
  testRenderCount(command, mkArtifact(), options.stripAnsi, pass, fail);
}

function runTest3(originalLog: any, command: IssueCommand, reporter: Reporter): void {
  originalLog(colors.bold(colors.cyan('\nTest 3: printReviewStatus silent mode prints path only')));
  const { pass, fail } = reporter;
  testSilent(command, mkArtifact(), pass, fail);
}

function mkStripAnsi(): (s: string) => string {
  const pattern = `[${String.fromCharCode(27)}]\\[[0-9;]*m`;
  return (s: string) => s.replaceAll(new RegExp(pattern, 'g'), '');
}

const capturedFromCommit0f039b8c = [
  'G1s0Nm0bWzMwbSBCSVRCVUNLRVQgQ0xPVUQgQVBJIExBVEVTVCBVUERBVEVTOiAbWzBtG1szNm0gaHR0cHM6Ly9kZXZlbG9w',
  'ZXIuYXRsYXNzaWFuLmNvbS9jbG91ZC9iaXRidWNrZXQgG1swbQrihLkgbGxtLmFkYXB0ZXIgZGVmYXVsdC1wcm92aWRlcj1h',
  'bnRocm9waWMgZGVmYXVsdC1tb2RlbD1jbGF1ZGUtc29ubmV0LTUtNQoK8J+UjSBEcnkgUnVuICBpc3N1ZSBURVNULTEyMwog',
  'ICBubyBjaGFuZ2VzIHdpbGwgYmUgbWFkZQoKICAgU3RhZ2VzIDogZmV0Y2gg4oaSIGZldGNoICB8ICBQbGF0Zm9ybTogamly',
  'YQoKCiAgW0ZFVENIXQogIPCfk6EgR0VUIC9qaXJhL2lzc3Vlcy9URVNULTEyMyAgW2ppcmFdCiAgICAg4oazIEZldGNoIHRp',
  'Y2tldCBURVNULTEyMwogICAgIOKGsyBSZXNwb25zZTogMjAwIE9LIOKAlCB0aWNrZXQgZGF0YQogIPCfk50gY3JlYXRlIF9f',
  'V0ZfSE9NRV9fL2ZpeHR1cmUvamlyYS9URVNULTEyMy5tZAogICAgICAgIyA8dGl0bGU+CiAgICAgICAKICAgICAgICoqVGlj',
  'a2V0OioqIFRFU1QtMTIzCiAgICAgICAqKlR5cGU6KiogPHR5cGU+CiAgICAgICAqKlN0YXR1czoqKiA8c3RhdHVzPgogICAg',
  'ICAgKipQcmlvcml0eToqKiA8cHJpb3JpdHk+CiAgICAgICAqKkFzc2lnbmVlOioqIDxhc3NpZ25lZT4KICAgICAgIAogICAg',
  'ICAgIyMgRGVzY3JpcHRpb24KICAgICAgIDxkZXNjcmlwdGlvbj4KCiAgMSBBUEkgY2FsbCDCtyAxIGZpbGUgY3JlYXRlZAoK',
  'ICBUZXJtaW5hbCBvdXRwdXQgcHJldmlldzoKICDilIIg4pyUIFRpY2tldCBmZXRjaGVkIGFuZCBzYXZlZCB0bzogX19XRl9I',
  'T01FX18vZml4dHVyZS9qaXJhL1RFU1QtMTIzLm1kCuKclCBSZW1vdmUgLS1kcnktcnVuIHRvIGV4ZWN1dGUKCg==',
].join('');

function dryRunBaseline(wfHome: string): string {
  return Buffer.from(capturedFromCommit0f039b8c, 'base64').toString('utf8').replaceAll('__WF_HOME__', wfHome);
}

function checkBuiltImports(): void {
  const moduleRequire = createRequire(__filename);
  const built = moduleRequire(path.join(__dirname, '../../dist/common/presentation/consola.service.js'));
  const theme = moduleRequire(path.join(__dirname, '../../dist/common/presentation/theme.js'));
  assert.equal(typeof new built.ConsolaService().print, 'function');
  assert.equal(typeof theme.colors.green, 'function');
}

function spawnDryRun(scratch: string) {
  return spawnSync(process.execPath, [
    path.join(__dirname, '../../dist/main.js'), 'issue', '--ticket-key', 'TEST-123', '--from', 'fetch',
    '--to', 'fetch', '--action', 'fix', '--dry-run', '--silent',
  ], {
    cwd: path.join(scratch, 'fixture'),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH, HOME: scratch, WF_HOME: path.join(scratch, 'state'), WF_REPOS_DIR: scratch,
      NO_COLOR: '1', FORCE_COLOR: '0', NODE_NO_WARNINGS: '1',
    },
  });
}

function runBuiltDryRun(scratch: string): void {
  fs.mkdirSync(path.join(scratch, 'fixture'));
  const result = spawnDryRun(scratch);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, dryRunBaseline(path.join(scratch, 'state')));
}

function builtPlainOutputScript(): string {
  const presenterPath = path.join(__dirname, '../../dist/common/presentation/cli-presenter.service.js');
  return [
    `const { CliPresenter } = require(${JSON.stringify(presenterPath)})`,
    'const presenter = new CliPresenter()',
    "presenter.stageHeader(2, 'Plan')",
    "presenter.progress('Working')",
    "presenter.outcome('success', 'Done')",
  ].join(';');
}

function checkBuiltPlainOutput(scratch: string): void {
  for (const forceColor of ['0', 'false']) {
    const env = {
      PATH: process.env.PATH, HOME: scratch, WF_HOME: path.join(scratch, 'color-state'),
      FORCE_COLOR: forceColor, TERM: 'dumb', NODE_NO_WARNINGS: '1',
    };
    const result = spawnSync(process.execPath, ['-e', builtPlainOutputScript()], { cwd: scratch, env, encoding: 'utf8' });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '\n🤖 STAGE 2: Plan\nWorking\n✔ Done\n');
  }
}

function checkBuiltDryRun(): void {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-presenter-'));
  try {
    checkBuiltImports();
    runBuiltDryRun(scratch);
    checkBuiltPlainOutput(scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function runTests(
  app: any,
  originalLog: typeof console.log,
  options: { stripAnsi: (s: string) => string; reporter: Reporter },
): Promise<void> {
  const agent = app.get(ReviewerAgent);
  runTest1(originalLog, agent, options.reporter);
  const command = app.get(IssueCommand);
  runTest2(originalLog, command, options);
  runTest3(originalLog, command, options.reporter);
}

async function main(): Promise<void> {
  console.log('Manual smoke: ReviewPresenter no double render\n');
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  const originalLog = console.log;
  const reporter = createReporter();
  await runTests(app, originalLog, { stripAnsi: mkStripAnsi(), reporter });
  checkBuiltDryRun();
  originalLog(`\n${reporter.counts.passed} passed, ${reporter.counts.failed} failed`);
  await app.close();
  if (reporter.counts.failed > 0) process.exit(1);
  originalLog('\nManual smoke test passed: no double render');
}

main().catch(error => {
  console.error(`\nManual smoke test failed: ${error.message}`);
  process.exit(1);
});
