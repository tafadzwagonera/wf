import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  buildPlanArtifactFilename,
  hashPlanArtifactSources,
  writePlanArtifactManifest,
} from '../../../src/common/utils/plan-artifact';

export const projectRoot = path.resolve(__dirname, '../../..');
export const distMainPath = path.join(projectRoot, 'dist', 'main.js');

export type FakeClaudeMode
  = | 'noop' | 'declare' | 'declareFormatted' | 'declareAndEdit' | 'writeEachPass' | 'deleteOrphan'
    | 'assessorProbe' | 'assessorRenumber' | 'assessorOmitOne' | 'assessorPullOutOfScope' | 'assessorSuperset'
    | 'assessorPartialOverlap' | 'intentFidelity'
    | 'planProblem' | 'planProblemMalformed' | 'planProblemNoChange' | 'untrackedFidelity' | 'interleavedToolResults' | 'fixOnFailure'
    | 'editWithDiff' | 'bashEditWithDiff' | 'writeNestedTernary' | 'nestedTernaryThenFix'
    | 'phasesSatisfied' | 'phasesUnchanged' | 'phasesFinding' | 'phasesUnchecked' | 'phasesMalformed'
    | 'assumptionPrecheck';

export type PlanOverrides = {
  steps?: string[];
  verification?: Record<string, unknown>;
  statusByFile?: Record<string, string>;
  extraFiles?: Record<string, string>;
  stepVerification?: Record<string, unknown>;
  estimatedComplexity?: string;
  skills?: string[];
  sourceName?: string;
  styleCheck?: Record<string, unknown>;
  risks?: string[];
  delegation?: 'model' | 'code';
};

export type ImplementHarness = {
  tempRoot: string;
  repoDir: string;
  binDir: string;
  homeDir: string;
  planPath: string;
  countFile: string;
  promptDir: string;
  envReportFile: string;
};

export type RunResult = { exitCode: number | null; output: string };

export type EnvReportEntry = { hasAnthropicApiKey: boolean; hasPath: boolean };

const fakeClaudeSource = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const here = __dirname;
if (process.argv[2] === '--version') {
  console.log('2.1.316 (Claude Code)');
  process.exit(0);
}
const { mode, countFile, promptDir, envReportFile } = JSON.parse(fs.readFileSync(path.join(here, 'scenario.json'), 'utf8'));
fs.appendFileSync(envReportFile, JSON.stringify({
  hasAnthropicApiKey: Boolean(process.env.ANTHROPIC_API_KEY), hasPath: Boolean(process.env.PATH),
}) + '\\n');
fs.appendFileSync(countFile, 'x\\n');
const n = fs.readFileSync(countFile, 'utf8').split('\\n').filter(Boolean).length;
const stdin = fs.readFileSync(0, 'utf8');
const fullPrompt = process.argv.slice(2).join('\\n') + '\\n' + stdin;
fs.writeFileSync(path.join(promptDir, n + '.txt'), fullPrompt);
const emit = (message) => console.log(JSON.stringify(message));
const toolUse = (name, file) => emit({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', name, input: { file_path: path.resolve(file) } }] },
});
const result = (text) => emit({
  type: 'result', subtype: 'success', is_error: false, result: text, session_id: 's1', num_turns: 1,
});
const respondAsAssessor = () => {
  const seenFile = path.join(here, 'assessor-seen.txt');
  fs.appendFileSync(seenFile, 'x');
  const call = fs.readFileSync(seenFile, 'utf8').length;
  const tags = [...fullPrompt.matchAll(/\\[Plan step (\\d+)\\]/g)].map(match => Number(match[1]));
  const done = index => ({ index, status: 'done' });
  const pending = [5, 6, 8, 9];
  const firstRound = tags.map(index => (
    pending.includes(index) ? { index, status: 'not-done', missing: 'still missing' } : done(index)
  ));
  const secondRound = mode === 'assessorOmitOne' && call === 2 ? tags.filter(index => index !== 9).map(done) : tags.map(done);
  const laterRounds = {
    assessorRenumber: [0, 1, 2, 3].map(done),
    assessorSuperset: [3, ...tags].map(done),
    assessorPartialOverlap: [0, 5, 6].map(done),
  };
  const laterRound = laterRounds[mode] ?? secondRound;
  const planProblemRound = tags.map(index => (
    call === 1 ? { index, status: 'not-done', missing: 'still missing' } : done(index)
  ));
  const statuses = mode.startsWith('planProblem')
    ? planProblemRound
    : mode === 'assessorPullOutOfScope' ? [done(9)] : call === 1 ? firstRound : laterRound;
  const checklistPaths = [
    ...[...fullPrompt.matchAll(/^- changed: .* -- (\\S+)\\x60$/gm)].map(match => match[1]),
    ...[...fullPrompt.matchAll(/^- untracked: read the file (\\S+)$/gm)].map(match => match[1]),
  ];
  const structuredOutput = fullPrompt.includes('## Mandatory inspection checklist')
    ? { statuses, inspectedPaths: checklistPaths }
    : { statuses };
  emit({
    type: 'result', subtype: 'success', is_error: false, result: '', structured_output: structuredOutput,
    session_id: 's1', num_turns: 1,
  });
};
const isAssessorPrompt = fullPrompt.includes('Index each step ONLY by its [Plan step N] tag');
const respondAsImplementer = () => {
let text = 'done';
if (mode.startsWith('phases') && n === 1) {
  fs.appendFileSync('src/a.ts', '// implemented\\n');
  toolUse('Edit', 'src/a.ts');
  if (mode !== 'phasesUnchanged') {
    fs.appendFileSync('src/b.ts', '// implemented\\n');
    toolUse('Edit', 'src/b.ts');
  }
}
if (mode === 'assumptionPrecheck' && !fs.readFileSync('src/a.ts', 'utf8').includes('implemented')) {
  fs.appendFileSync('src/a.ts', '// implemented\\n');
  toolUse('Edit', 'src/a.ts');
}
if (mode === 'planProblem' && n === 1) {
  fs.appendFileSync('src/a.ts', '// implemented\\n');
  toolUse('Edit', 'src/a.ts');
  text = 'Done.\\nPLAN-PROBLEM: 1 | resolver differs from plan text | matched the runtime resolver';
}
if (mode === 'planProblemNoChange' && n === 1) {
  text = 'Nothing to edit.\\nPLAN-PROBLEM: 1 | file is protected | left it unchanged';
}
if (mode === 'planProblemMalformed' && n === 1) {
  fs.appendFileSync('src/a.ts', '// implemented\\n');
  toolUse('Edit', 'src/a.ts');
  text = 'Done.\\nPLAN-PROBLEM: 1 | only two parts';
}
if (mode.startsWith('assessor') && n === 1) {
  fs.appendFileSync('src/a.ts', '// implemented\\n');
  toolUse('Edit', 'src/a.ts');
}
if (mode === 'intentFidelity' && n === 1) {
  fs.appendFileSync('src/a.ts', '// implemented\\n');
  toolUse('Edit', 'src/a.ts');
}
if (mode === 'untrackedFidelity' && n === 1) {
  fs.appendFileSync('src/a.ts', '// implemented\\n');
  toolUse('Edit', 'src/a.ts');
  fs.mkdirSync('scripts', { recursive: true });
  fs.writeFileSync('scripts/new-tool.sh', '#!/bin/sh\\nset -eu\\n');
  toolUse('Write', 'scripts/new-tool.sh');
}
if (mode === 'interleavedToolResults' && n === 1) {
  const bash = (id, command) => emit({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
  });
  const toolResult = (toolUseId, content, isError) => emit({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError }] },
  });
  bash('b1', 'bash -c "broken"');
  bash('b2', 'git status');
  toolResult('b1', 'syntax error near unexpected token', true);
  toolResult('b2', 'exit code 0', false);
}
if (mode === 'editWithDiff' && n === 1) {
  const diffToolUse = (name, file, input) => emit({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name, input: { file_path: path.resolve(file), ...input } }] },
  });
  fs.appendFileSync('src/a.ts', '// alpha\\n');
  diffToolUse('Edit', 'src/a.ts', { old_string: 'alpha', new_string: 'beta' });
  fs.writeFileSync('src/diff-new.ts', 'x\\ny\\n');
  diffToolUse('Write', 'src/diff-new.ts', { content: 'x\\ny\\n' });
  const longContent = Array.from({ length: 25 }, (_, index) => 'row' + index).join('\\n');
  fs.writeFileSync('src/diff-long.ts', longContent);
  diffToolUse('Write', 'src/diff-long.ts', { content: longContent });
}
if (mode === 'bashEditWithDiff' && n === 1) {
  emit({ type: 'system', subtype: 'init', session_id: 's1' });
  emit({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'sh1', name: 'Bash', input: { command: "python3 -c 'edit src/a.ts'" } }] },
  });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  fs.appendFileSync('src/a.ts', 'export const added = 1;\\n');
  fs.writeFileSync('src/shell-new.ts', 'made\\n');
  emit({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'sh1', content: 'ok', is_error: false }] },
  });
}
if (mode === 'writeEachPass' && n > 1) {
  fs.writeFileSync('extra-' + n + '.ts', 'export {};\\n');
  toolUse('Write', 'extra-' + n + '.ts');
}
const nestedTernary = 'export const pick = (a: boolean, b: boolean) => (a ? (b ? 1 : 2) : 3);\\n';
if ((mode === 'writeNestedTernary' || mode === 'nestedTernaryThenFix') && n === 1) {
  fs.writeFileSync('src/bad.ts', nestedTernary);
  toolUse('Write', 'src/bad.ts');
}
if (mode === 'nestedTernaryThenFix' && fullPrompt.includes('enforced verification commands failed')) {
  fs.writeFileSync('src/bad.ts', 'export const pick = (a: boolean) => (a ? 1 : 3);\\n');
  toolUse('Write', 'src/bad.ts');
}
if (mode === 'fixOnFailure' && fullPrompt.includes('enforced verification commands failed')) {
  fs.writeFileSync('fixed.marker', 'fixed\\n');
  toolUse('Write', 'fixed.marker');
}
if (mode === 'deleteOrphan' && n === 1) {
  fs.rmSync('src/orphan.ts', { force: true });
}
if (mode === 'declare' && n === 2) {
  text = 'All good.\\nNO-CHANGE: src/a.ts\\n- NO-CHANGE: \`./src/b.ts\`\\nNO-CHANGE: src/other.ts';
}
if (mode === 'declareFormatted' && n === 2) {
  text = '**NO-CHANGE: src/a.ts**\\nNO-CHANGE: "src/b.ts".';
}
if (mode === 'declareAndEdit' && n === 2) {
  fs.appendFileSync('src/a.ts', '// edited\\n');
  toolUse('Edit', 'src/a.ts');
  text = 'NO-CHANGE: src/a.ts\\nNO-CHANGE: src/b.ts';
}
result(text);
};
const isIdentifyPrompt = fullPrompt.includes('Turn its summary, steps, risks and files into claims');
const isInvestigatorPrompt = fullPrompt.includes('Verify this claim against the repository.');
const respondStructured = (structuredOutput) => emit({
  type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(structuredOutput),
  structured_output: structuredOutput, session_id: 's1', num_turns: 1,
});
const respondAsIdentify = () => respondStructured({
  claims: [{ id: 'c1', kind: 'assumption', statement: 'helper foo exists', files: ['src/a.ts'], steps: [1] }],
});
const respondAsInvestigator = () => respondStructured({
  verdict: 'refuted', summary: 'helper foo is not defined in src/a.ts',
  evidence: [{ file: 'src/a.ts', line: 1, quote: 'export {};' }],
});
const isFidelityPrompt = fullPrompt.includes('## Plan step') && fullPrompt.includes('## Your task');
const usesFidelityStub = mode === 'intentFidelity' || mode === 'untrackedFidelity' || mode.startsWith('planProblem')
  || mode.startsWith('phases');
const phaseFidelityReplies = {
  phasesFinding: { claimCount: 1, findings: [{ severity: 'error', claim: 'claim', deviation: 'deviation' }] },
  phasesUnchecked: { claimCount: 0, findings: [] },
};
const respondAsPhaseFidelity = () => {
  if (mode === 'phasesMalformed') return result('not json');
  emit({
    type: 'result', subtype: 'success', is_error: false, result: '',
    structured_output: phaseFidelityReplies[mode] ?? { claimCount: 1, findings: [] },
    session_id: 's1', num_turns: 1,
  });
};
if (mode === 'assumptionPrecheck' && isIdentifyPrompt) respondAsIdentify();
else if (mode === 'assumptionPrecheck' && isInvestigatorPrompt) respondAsInvestigator();
else if (mode.startsWith('phases') && isFidelityPrompt) respondAsPhaseFidelity();
else if (usesFidelityStub && isFidelityPrompt) result('{"findings":[]}');
else if ((mode.startsWith('assessor') || usesFidelityStub) && isAssessorPrompt) respondAsAssessor();
else respondAsImplementer();
`;

type StageConfigOverrides = Pick<PlanOverrides, 'stepVerification' | 'skills' | 'styleCheck' | 'delegation'>;

const buildImplementStageConfig = (
  { stepVerification, skills, styleCheck, delegation }: StageConfigOverrides,
): string => {
  const extras = [
    ...(delegation ? [`delegation: ${JSON.stringify(delegation)}`] : []),
    ...(stepVerification ? [`planStepVerification: ${JSON.stringify(stepVerification)}`] : []),
    ...(styleCheck ? [`styleCheck: ${JSON.stringify(styleCheck)}`] : []),
    ...(skills ? [`skills: ${JSON.stringify(skills)}`] : []),
  ];
  return `    implement: { provider: 'anthropic', backend: 'cli'${extras.map(extra => `, ${extra}`).join('')} },`;
};

const buildWfConfig = (overrides: StageConfigOverrides): string => [
  'module.exports = {',
  '  ai: [',
  "    { provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'test-key' },",
  '  ],',
  '  stages: {',
  buildImplementStageConfig(overrides),
  '  },',
  '};',
  '',
].join('\n');

const git = (cwd: string, args: string[]): void => {
  spawnSync('git', args, { cwd, stdio: 'pipe' });
};

const initRepo = (repoDir: string, plannedFiles: string[], overrides: PlanOverrides): void => {
  const extraFiles = overrides.extraFiles ?? {};
  git(repoDir, ['init']);
  git(repoDir, ['config', 'user.email', 'test@test.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repoDir, 'wf.config.js'), buildWfConfig(overrides), 'utf-8');
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Smoke\n', 'utf-8');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  for (const file of plannedFiles) fs.writeFileSync(path.join(repoDir, file), 'export {};\n', 'utf-8');
  for (const [file, content] of Object.entries(extraFiles)) fs.writeFileSync(path.join(repoDir, file), content, 'utf-8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
};

const buildAffectedFiles = (
  repoName: string, plannedFiles: string[], statusByFile: Record<string, string> = {},
): Array<string | { filePath: string; status: string }> =>
  plannedFiles.map(file => statusByFile[file]
    ? { filePath: `${repoName}/${file}`, status: statusByFile[file] }
    : `${repoName}/${file}`);

const buildPlanJson = (
  repoName: string, plannedFiles: string[], overrides: PlanOverrides = {},
): string => JSON.stringify({
  action: 'fix',
  summary: 'smoke test plan',
  steps: overrides.steps ?? ['step 1'],
  estimatedComplexity: overrides.estimatedComplexity ?? 'low',
  affectedFiles: buildAffectedFiles(repoName, plannedFiles, overrides.statusByFile),
  affectedRepositories: [repoName],
  risks: (overrides.risks ?? []).map(description => ({ description, severity: 'low' })),
  ...(overrides.verification ? { verification: overrides.verification } : {}),
});

const writePlanArtifact = (
  homeDir: string, repoName: string, plannedFiles: string[], overrides: PlanOverrides = {},
): string => {
  const sourceStem = overrides.sourceName ?? 'source';
  const hash = hashPlanArtifactSources([sourceStem]);
  const planPath = path.join(homeDir, '.wf', repoName, buildPlanArtifactFilename({ hash, action: 'fix', format: 'json' }));
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  fs.writeFileSync(planPath, buildPlanJson(repoName, plannedFiles, overrides), 'utf-8');
  writePlanArtifactManifest({
    artifactPath: planPath, action: 'fix', createdAt: new Date().toISOString(),
    hash, format: 'json', sourceKind: 'custom', sourceName: sourceStem,
  });
  return planPath;
};

const homeStateDirs = (homeDir: string): string[] => [
  path.join(homeDir, '.wf', 'logs'),
  path.join(homeDir, '.wf', 'state'),
];

const buildLayoutPaths = (tempRoot: string): Omit<ImplementHarness, 'planPath'> => ({
  tempRoot,
  repoDir: path.join(tempRoot, 'repo'),
  binDir: path.join(tempRoot, 'bin'),
  homeDir: path.join(tempRoot, 'home'),
  promptDir: path.join(tempRoot, 'prompts'),
  countFile: path.join(tempRoot, 'spawn-count.txt'),
  envReportFile: path.join(tempRoot, 'env-report.log'),
});

const createLayout = (tempRoot: string): Omit<ImplementHarness, 'planPath'> => {
  const layout = buildLayoutPaths(tempRoot);
  for (const dir of [layout.repoDir, layout.binDir, layout.promptDir, ...homeStateDirs(layout.homeDir)]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(layout.countFile, '');
  fs.writeFileSync(layout.envReportFile, '');
  return layout;
};

const installFakeClaude = (layout: Omit<ImplementHarness, 'planPath'>, mode: FakeClaudeMode): void => {
  const { binDir, countFile, promptDir, envReportFile } = layout;
  fs.writeFileSync(path.join(binDir, 'scenario.json'), JSON.stringify({ mode, countFile, promptDir, envReportFile }));
  fs.writeFileSync(path.join(binDir, 'claude'), fakeClaudeSource, { mode: 0o755 });
};

export const setupImplementHarness = (
  prefix: string, mode: FakeClaudeMode, plannedFiles: string[], overrides: PlanOverrides = {},
): ImplementHarness => {
  const layout = createLayout(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  installFakeClaude(layout, mode);
  initRepo(layout.repoDir, plannedFiles, overrides);
  const planPath = writePlanArtifact(layout.homeDir, path.basename(layout.repoDir), plannedFiles, overrides);
  return { ...layout, planPath };
};

export const rewritePlan = (harness: ImplementHarness, plannedFiles: string[], overrides: PlanOverrides): void => {
  fs.writeFileSync(harness.planPath, buildPlanJson(path.basename(harness.repoDir), plannedFiles, overrides), 'utf-8');
};

const withoutUnsetKeys = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined));

const buildImplementEnv = (
  harness: ImplementHarness, extraEnv: Record<string, string | undefined>,
): NodeJS.ProcessEnv => withoutUnsetKeys({
  ...process.env,
  ...extraEnv,
  HOME: harness.homeDir,
  PATH: `${harness.binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
});

export const runImplement = (
  harness: ImplementHarness, timeoutMs = 60_000, extraEnv: Record<string, string | undefined> = {},
): RunResult => {
  const env = buildImplementEnv(harness, extraEnv);
  const result = spawnSync(
    'node',
    [distMainPath, 'issue:implement', harness.planPath, '--silent', '--no-branch', '--skip-install'],
    { cwd: harness.repoDir, env, encoding: 'utf-8', maxBuffer: 1024 * 1024 * 10, timeout: timeoutMs },
  );
  return { exitCode: result.status, output: `${result.stdout ?? ''}\n${result.stderr ?? ''}` };
};

export const countSpawns = (harness: ImplementHarness): number =>
  fs.readFileSync(harness.countFile, 'utf-8').split('\n').filter(Boolean).length;

export const readPrompt = (harness: ImplementHarness, callNumber: number): string => {
  const promptPath = path.join(harness.promptDir, `${callNumber}.txt`);
  return fs.existsSync(promptPath) ? fs.readFileSync(promptPath, 'utf-8') : '';
};

export const readEnvReport = (harness: ImplementHarness): EnvReportEntry[] =>
  fs.readFileSync(harness.envReportFile, 'utf-8').split('\n').filter(Boolean).map(line => JSON.parse(line));

export const cleanupHarness = (harness: ImplementHarness): void => {
  fs.rmSync(harness.tempRoot, { recursive: true, force: true });
};

export const readWfLogs = (harness: ImplementHarness): string => {
  const logDir = path.join(harness.homeDir, '.wf', 'logs');
  if (!fs.existsSync(logDir)) return '';
  return fs.readdirSync(logDir).map(name => fs.readFileSync(path.join(logDir, name), 'utf-8')).join('');
};

export const styleCheckToolDir = (harness: ImplementHarness): string =>
  path.join(harness.homeDir, '.wf', 'tools', 'style-check');
