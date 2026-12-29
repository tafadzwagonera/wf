/**
 * Manual smoke test: a generated plan artifact writes each risk as `[<high|medium|low>, <number>]`
 *
 * Run: nr test:manual issue-plan-risk-label-format.smoke
 *
 * Scenario: a user runs `issue:plan -f md` through the compiled CLI. The model (a
 * deterministic fake `claude` binary on PATH) returns a plan with three risks: a high risk at 0.5
 * with a verified trace, a medium risk with no probability, and a high risk at 0.4 that cites
 * evidence but no trace, so wf lowers its tier.
 *
 * Verifies:
 *   1. The command exits 0 and writes the Markdown plan under `~/.wf/<repo>/`
 *   2. The first risk renders as `- [high, 0.5] `
 *   3. The risk without a probability renders as `- [medium, 1] `
 *   4. The lowered risk keeps its stated severity (`- [high, 0.4] `) with an `(insufficient evidence)` marker
 *   5. No risk line contains an arrow or the text `risk ` followed by a digit
 *
 * Wire up: temp repo with a `source.md` the plan cites; `wf.config.js` selects the anthropic provider
 * with `backend: 'cli'`; isolated HOME. Teardown: remove the temp root.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildPlanArtifactFilename, hashPlanArtifactSources } from '../../src/common/utils/plan-artifact';
import { createReporter, summarise } from './support/reporter';

const projectRoot = path.resolve(__dirname, '../..');
const distMainPath = path.join(projectRoot, 'dist', 'main.js');
const { counts, pass, fail } = createReporter();

const citation = { file: 'source.md', line: 1, quote: '# Smoke source' };

const planJson = JSON.stringify({
  action: 'fix',
  summary: 'Risk label format plan',
  steps: ['Step 1'],
  estimatedComplexity: 'low',
  affectedRepositories: ['repo'],
  risks: [
    {
      description: 'Shared module change', severity: 'high', risk: 0.5, evidence: [citation],
      entryPointTrace: [citation],
    },
    { description: 'Config drift', severity: 'medium', evidence: [citation] },
    { description: 'Thin evidence claim', severity: 'high', risk: 0.4, evidence: [citation] },
  ],
});

const fakeClaudeScript = `#!/usr/bin/env node
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  console.log(JSON.stringify({
    type: 'result', subtype: 'success', result: ${JSON.stringify(planJson)}, session_id: 'sess-label-1',
  }));
});
`;

const configContent = [
  'module.exports = {',
  "  ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'test-key' }],",
  "  stages: { plan: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6' } },",
  '};',
  '',
].join('\n');

const riskLines = (markdown: string): string[] => {
  const lines = markdown.split('\n');
  const start = lines.findIndex(line => line.trim() === '## Risks');
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(line => line.startsWith('## '));
  return (end < 0 ? rest : rest.slice(0, end)).filter(line => line.startsWith('- ['));
};

type Workspace = { repoDir: string; homeDir: string; binDir: string };

function setupWorkspace(root: string): Workspace {
  const workspace = { repoDir: path.join(root, 'repo'), homeDir: path.join(root, 'home'), binDir: path.join(root, 'bin') };
  const stateDirs = [path.join(workspace.homeDir, '.wf', 'logs'), path.join(workspace.homeDir, '.wf', 'state')];
  for (const dir of [workspace.repoDir, workspace.binDir, ...stateDirs]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(workspace.repoDir, 'wf.config.js'), configContent);
  fs.writeFileSync(path.join(workspace.repoDir, 'source.md'), '# Smoke source\n\nForces the real plan stage to call the CLI.\n');
  return workspace;
}

function installFakeClaude(binDir: string): void {
  const claudePath = path.join(binDir, 'claude');
  fs.writeFileSync(claudePath, fakeClaudeScript);
  fs.chmodSync(claudePath, 0o755);
}

const buildEnv = ({ homeDir, binDir }: Workspace): NodeJS.ProcessEnv => ({
  ...process.env,
  HOME: homeDir,
  WF_SKIP_CLI_VERSION_CHECK: '1',
  PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
});

const planArgs = (repoDir: string): string[] => [
  distMainPath, 'issue:plan', '--action', 'fix', '--custom-plan', path.join(repoDir, 'source.md'), '--silent', '-f', 'md',
];

const planPathFor = ({ homeDir, repoDir }: Workspace): string => {
  const filename = buildPlanArtifactFilename({ hash: hashPlanArtifactSources(['source']), action: 'fix', format: 'md' });
  return path.join(homeDir, '.wf', path.basename(repoDir), filename);
};

function runPlan(root: string): { status: number | null; output: string; planPath: string } {
  const workspace = setupWorkspace(root);
  installFakeClaude(workspace.binDir);
  const result = spawnSync('node', planArgs(workspace.repoDir), {
    cwd: workspace.repoDir, env: buildEnv(workspace), encoding: 'utf-8', maxBuffer: 1024 * 1024 * 10,
  });
  return {
    status: result.status,
    output: `${result.stdout ?? ''}\n${result.stderr ?? ''}`,
    planPath: planPathFor(workspace),
  };
}

const labelExpectations: Array<[string, (line: string) => boolean]> = [
  ['high risk renders as "- [high, 0.5] "', line => line.startsWith('- [high, 0.5] Shared module change')],
  ['risk without probability renders as "- [medium, 1] "', line => line.startsWith('- [medium, 1] Config drift')],
  [
    'lowered risk keeps its stated severity with an insufficient-evidence marker',
    line => line.startsWith('- [high, 0.4] Thin evidence claim') && line.includes('(insufficient evidence)'),
  ],
];

function checkExpectedLabels(lines: string[]): void {
  for (const [name, matches] of labelExpectations) {
    if (lines.some(matches)) pass(name);
    else fail(name, lines.join('\n'));
  }
}

function checkNoLegacyMarkers(lines: string[]): void {
  const offenders = lines.filter(line => line.includes('→') || /\brisk \d/.test(line));
  if (offenders.length === 0) pass('no risk line shows an arrow or the word "risk" before a number');
  else fail('risk lines must not show an arrow or "risk <number>"', offenders.join('\n'));
}

function checkPlan(planPath: string, output: string): void {
  if (!fs.existsSync(planPath)) {
    fail('expected the Markdown plan artifact', `planPath: ${planPath}\n${output.slice(0, 800)}`);
    return;
  }
  pass('Markdown plan written');
  const lines = riskLines(fs.readFileSync(planPath, 'utf-8'));
  checkExpectedLabels(lines);
  checkNoLegacyMarkers(lines);
}

function requireDist(): void {
  if (fs.existsSync(distMainPath)) return;
  fail('dist/main.js must exist before running this smoke test', 'Run `nest build` first.');
  process.exit(1);
}

async function main(): Promise<void> {
  console.log('\nissue:plan risk label format\n');
  requireDist();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-plan-risk-label-'));
  try {
    const { status, output, planPath } = runPlan(root);
    if (status === 0) pass('command exits 0');
    else fail('command should exit 0', output.slice(0, 800));
    checkPlan(planPath, output);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
