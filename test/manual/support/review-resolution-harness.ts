import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { seedPlanArtifact } from './plan-artifact-seed';
import type { PtyRunResult, PtyStep } from './plan-chat-pty-harness';
import { readSkillContent } from '../../../src/skills/skill-content';

export const projectRoot = path.resolve(__dirname, '../../..');
export const distMainPath = path.join(projectRoot, 'dist', 'main.js');
export const REPO_NAME = 'repo';
export const CUSTOM_SOURCE_FILE = 'spec.md';

export type ScenarioResponse = { text: string; editFile?: string; investigatorDispatches?: number };
export type ScenarioRole = 'review' | 'plan' | 'implement';
export type Scenario = Record<ScenarioRole, ScenarioResponse[]>;

export type HarnessOptions = {
  planSkills?: string[];
  implementSkills?: string[];
  fromStage?: 'plan' | 'review';
};

export type ResolutionHarness = {
  tempRoot: string;
  repoDir: string;
  binDir: string;
  homeDir: string;
  artifactDir: string;
  countFile: string;
  options: HarnessOptions;
};

const fakeClaudeSource = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const here = __dirname;
if (process.argv[2] === '--version') {
  console.log('2.1.316 (Claude Code)');
  process.exit(0);
}
const { scenario, countFile } = JSON.parse(fs.readFileSync(path.join(here, 'scenario.json'), 'utf8'));
const input = fs.readFileSync(0, 'utf8');
const fullPrompt = process.argv.slice(2).join('\\n') + '\\n' + input;
if (fullPrompt.includes('Summarize the review for the developer')) {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Review summarised.' }));
  process.exit(0);
}
fs.appendFileSync(countFile, 'x\\n');
const n = fs.readFileSync(countFile, 'utf8').split('\\n').filter(Boolean).length;
fs.writeFileSync(path.join(path.dirname(countFile), 'prompt-' + n + '.txt'), fullPrompt);
const role = fullPrompt.includes('You are a code reviewer') ? 'review'
  : fullPrompt.includes('software architect') ? 'plan' : 'implement';
const roleCountFile = countFile + '.' + role;
fs.appendFileSync(roleCountFile, 'x');
const roleCount = fs.readFileSync(roleCountFile, 'utf8').length;
const roleResponses = scenario[role];
const response = roleResponses[Math.min(roleCount, roleResponses.length) - 1];
const emit = (message) => console.log(JSON.stringify(message));
const sessionId = 'sess-' + n;
if (response.editFile) {
  fs.appendFileSync(response.editFile, '// resolved\\n');
  emit({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: path.resolve(response.editFile) } }] },
  });
}
const dispatchIds = Array.from({ length: response.investigatorDispatches ?? 0 }, (_, i) => 'agent-' + n + '-' + i);
if (dispatchIds.length) {
  emit({
    type: 'assistant',
    session_id: sessionId,
    message: { content: dispatchIds.map(id => ({
      type: 'tool_use', id, name: 'Agent', input: { subagent_type: 'wf-investigator', description: 'Validate issue', prompt: 'Cite file:line evidence.' },
    })) },
  });
  emit({
    type: 'user',
    session_id: sessionId,
    message: { content: dispatchIds.map(id => ({ type: 'tool_result', tool_use_id: id, content: 'done' })) },
  });
}
emit({ type: 'result', subtype: 'success', is_error: false, result: response.text, session_id: sessionId, num_turns: 1 });
`;

const buildConfig = (options: HarnessOptions): string => [
  'module.exports = {',
  '  ai: [',
  "    { provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'test-key' },",
  '  ],',
  '  stages: {',
  "    plan: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6',"
  + ` skills: ${JSON.stringify(options.planSkills ?? [])} },`,
  `    implement: { provider: 'anthropic', backend: 'cli', skills: ${JSON.stringify(options.implementSkills ?? [])} },`,
  "    review: { provider: 'anthropic', backend: 'cli', model: 'claude-sonnet-4-6' },",
  '  },',
  '};',
  '',
].join('\n');

const runGit = (cwd: string, args: string[]): void => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf-8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
};

const initRepoWithUncommittedChange = (repoDir: string, options: HarnessOptions): void => {
  fs.writeFileSync(path.join(repoDir, 'wf.config.js'), buildConfig(options), 'utf-8');
  fs.writeFileSync(path.join(repoDir, 'greeter.js'), "exports.greet = () => 'hello';\n", 'utf-8');
  runGit(repoDir, ['init']);
  runGit(repoDir, ['config', 'user.email', 'smoke@example.com']);
  runGit(repoDir, ['config', 'user.name', 'Smoke Test']);
  runGit(repoDir, ['add', '.']);
  runGit(repoDir, ['commit', '-m', 'base']);
  fs.writeFileSync(path.join(repoDir, 'greeter.js'), "exports.greet = () => 'hello there';\n", 'utf-8');
};

const originalPlan = {
  action: 'fix', summary: 'Original smoke plan', steps: [{ description: 'Edit repo/greeter.js' }],
  estimatedComplexity: 'low', affectedFiles: [{ filePath: `${REPO_NAME}/greeter.js`, status: 'found' }],
  affectedRepositories: [REPO_NAME], risks: [],
};

const createDirectories = (harness: ResolutionHarness): void => {
  const dirs = [
    harness.repoDir, harness.binDir, harness.artifactDir,
    path.join(harness.homeDir, '.wf', 'logs'), path.join(harness.homeDir, '.wf', 'state'),
  ];
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
};

const writeScenarioFiles = (harness: ResolutionHarness, scenario: Scenario): void => {
  createDirectories(harness);
  fs.writeFileSync(harness.countFile, '');
  fs.writeFileSync(
    path.join(harness.binDir, 'scenario.json'), JSON.stringify({ scenario, countFile: harness.countFile })
  );
  fs.writeFileSync(path.join(harness.binDir, 'claude'), fakeClaudeSource, { mode: 0o755 });
  fs.writeFileSync(path.join(harness.artifactDir, CUSTOM_SOURCE_FILE), '# Spec\n\nSmoke source.\n');
  if (harness.options.fromStage !== 'plan') {
    seedPlanArtifact({
      artifactDir: harness.artifactDir, sourceName: 'spec', action: 'fix', plan: originalPlan, sourceKind: 'custom',
    });
  }
  initRepoWithUncommittedChange(harness.repoDir, harness.options);
};

export const setupResolutionHarness = (
  prefix: string, scenario: Scenario, options: HarnessOptions = {}
): ResolutionHarness => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(tempRoot, 'home');
  const harness: ResolutionHarness = {
    tempRoot, homeDir, repoDir: path.join(tempRoot, REPO_NAME), binDir: path.join(tempRoot, 'bin'),
    artifactDir: path.join(homeDir, '.wf', REPO_NAME), countFile: path.join(tempRoot, 'spawn-count.txt'), options,
  };
  writeScenarioFiles(harness, scenario);
  return harness;
};

const requiredInvestigatorDispatches = (issues: Record<string, unknown>[]): number => {
  const highOrMedium = issues.filter(issue => issue.severity !== 'low').length;
  const lowIssueFiles = new Set(issues.filter(issue => issue.severity === 'low').map(issue => issue.file));
  return highOrMedium + lowIssueFiles.size;
};

export const buildReviewResponse = (issues: Record<string, unknown>[]): ScenarioResponse => ({
  investigatorDispatches: requiredInvestigatorDispatches(issues),
  text: JSON.stringify({
    summary: 'Smoke review', issues, suggestions: [], approved: issues.length === 0, traceProvenance: 'unavailable',
    ...(issues.length === 0 ? {} : { approvalReason: 'Issues need resolving' }),
  }),
});

export const buildResolutionPlanResponse = (): ScenarioResponse => ({
  text: JSON.stringify({
    action: 'fix', summary: 'Resolve review findings',
    steps: [{ description: 'Edit repo/greeter.js to fix the issue' }],
    estimatedComplexity: 'low', affectedFiles: [{ filePath: `${REPO_NAME}/greeter.js`, status: 'found' }],
    affectedRepositories: [REPO_NAME], risks: [],
  }),
});

export const buildImplementResponse = (): ScenarioResponse => ({ text: 'done', editFile: 'greeter.js' });

const issueArgv = (harness: ResolutionHarness): string[] => [
  'node', distMainPath, 'issue', '--action', 'fix', '--custom-plan', CUSTOM_SOURCE_FILE,
  '--repos', REPO_NAME, '--from', harness.options.fromStage ?? 'review', '--to', 'review', '--no-branch',
];

export type SpawnPrompt = { spawn: number; role: ScenarioRole; text: string; resumes: string | undefined };

const classifyRole = (text: string): ScenarioRole => {
  if (text.includes('You are a code reviewer')) return 'review';
  return text.includes('software architect') ? 'plan' : 'implement';
};

export const listSpawnPrompts = (harness: ResolutionHarness): SpawnPrompt[] => fs.readdirSync(harness.tempRoot)
  .map(name => /^prompt-(\d+)\.txt$/.exec(name)?.[1])
  .filter((spawn): spawn is string => spawn !== undefined)
  .map(Number)
  .sort((a, b) => a - b)
  .map(spawn => {
    const text = fs.readFileSync(path.join(harness.tempRoot, `prompt-${spawn}.txt`), 'utf-8');
    return { spawn, role: classifyRole(text), text, resumes: /^--resume\n(sess-\d+)/m.exec(text)?.[1] };
  });

export const LOADED_SKILL_TEXT = 'already loaded';
export const LOADED_SKILL_REMINDER = 'Follow the loaded skill';

const greeterCitation = { file: 'greeter.js', line: 1, quote: "exports.greet = () => 'hello there';" };

export const resolutionErrorIssue = {
  severity: 'high', risk: 1, message: 'greet is not friendly enough', ...greeterCitation,
  evidence: [{ ...greeterCitation, note: 'the greeting is curt' }],
  entryPointTrace: { entryPoint: 'greet()', steps: [greeterCitation] },
  concreteTrigger: {
    input: 'greet()', expectedOutput: 'a friendly greeting', actualOutput: 'hello there', triggerPath: [greeterCitation],
  },
};

export type SkillSections = { plan: string; implement: string };

const loadSkillSection = async (skillId: string): Promise<string> => {
  const content = await readSkillContent(skillId);
  if (content === null) throw new Error(`SKILL.md not found for ${skillId}`);
  return `## Skill: ${skillId}\n${content.trimEnd()}`;
};

export const loadSkillSections = async (): Promise<SkillSections> => ({
  plan: await loadSkillSection('writing-plans'),
  implement: await loadSkillSection('coding-style'),
});

export const hasNoLoadedSkillText = (prompt: SpawnPrompt | undefined): boolean =>
  prompt !== undefined && !prompt.text.includes(LOADED_SKILL_REMINDER) && !prompt.text.includes(LOADED_SKILL_TEXT);

export const startsNewSession = (prompt: SpawnPrompt | undefined): boolean =>
  prompt !== undefined && prompt.resumes === undefined
  && !/^--resume$/m.test(prompt.text) && !prompt.text.includes('--fork-session');

export const describeSpawnPrompt = (prompt: SpawnPrompt | undefined): string =>
  prompt ? `spawn ${prompt.spawn} (${prompt.role}) resumes ${prompt.resumes ?? 'nothing'}` : 'no prompt found';

export const runIssueInPty = (
  harness: ResolutionHarness, steps: PtyStep[], timeoutSeconds = 120
): PtyRunResult => {
  const paths = writePtyScenario(harness, steps, timeoutSeconds);
  const run = spawnSync('python3', ['-I', path.join(__dirname, 'pty-driver.py'), paths.scenarioPath], {
    encoding: 'utf-8', timeout: (timeoutSeconds + 15) * 1000,
  });
  return readPtyResult(paths, run.stderr);
};

const writePtyScenario = (harness: ResolutionHarness, steps: PtyStep[], timeoutSeconds: number): {
  outputPath: string;
  resultPath: string;
  scenarioPath: string;
} => {
  const outputPath = path.join(harness.tempRoot, 'pty-output.bin');
  const resultPath = path.join(harness.tempRoot, 'pty-result.json');
  const scenarioPath = path.join(harness.tempRoot, 'pty-scenario.json');
  const env = createPtyEnvironment(harness);
  writePtyScenarioFile(scenarioPath, harness, env, steps, timeoutSeconds, outputPath, resultPath);
  return { outputPath, resultPath, scenarioPath };
};

const createPtyEnvironment = (harness: ResolutionHarness): NodeJS.ProcessEnv => ({
  ...process.env, HOME: harness.homeDir, WF_SKIP_CLI_VERSION_CHECK: '1', TERM: 'xterm-256color',
  PATH: `${harness.binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
});

const writePtyScenarioFile = (
  scenarioPath: string, harness: ResolutionHarness, env: NodeJS.ProcessEnv, steps: PtyStep[],
  timeoutSeconds: number, outputPath: string, resultPath: string,
): void => {
  fs.writeFileSync(scenarioPath, JSON.stringify({
    argv: issueArgv(harness), cwd: harness.repoDir, env, cols: 160, rows: 40, timeoutSeconds, steps,
    outputPath, resultPath,
  }));
};

const readPtyResult = (paths: ReturnType<typeof writePtyScenario>, stderr: string): PtyRunResult => {
  const { outputPath, resultPath } = paths;
  if (!fs.existsSync(resultPath)) {
    return { exitCode: null, timedOut: true, failure: `pty driver failed: ${stderr}`, output: '', marks: {} };
  }
  const result = JSON.parse(fs.readFileSync(resultPath, 'utf-8'));
  return { ...result, output: fs.readFileSync(outputPath).toString('latin1') };
};

export const cleanupResolutionHarness = (harness: ResolutionHarness): void => {
  fs.rmSync(harness.tempRoot, { recursive: true, force: true });
};
