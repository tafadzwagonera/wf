import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { restoreEnv, withEnv } from '../testing/env';
import type { CliPresenter } from '../presentation/cli-presenter.service';
import { listChangedFiles } from '../../integrations/ai/adapters/shared-routing';
import { isCommandFailure } from '../../integrations/ai/adapters/verification-report';
import { FUNCTION_LENGTH_RULE } from './style-check-config';
import {
  STYLE_CHECK_MAX_REPORTED_FINDINGS,
  resetStyleCheckInstallFailure,
  runStyleCheck,
} from './style-check-runner';

const mockExecAsync = jest.fn();

jest.mock('node:child_process', () => {
  const { promisify } = jest.requireActual('node:util');
  const exec = Object.assign(jest.fn(), { [promisify.custom]: (...args: unknown[]) => mockExecAsync(...args) });
  return { ...jest.requireActual('node:child_process'), spawnSync: jest.fn(), exec };
});

jest.mock('../../integrations/ai/adapters/shared-routing', () => ({
  listChangedFiles: jest.fn(),
}));

type SpawnResult = ReturnType<typeof spawnSync>;

interface SpawnRoutes {
  git?: SpawnResult;
  install?: SpawnResult;
  eslint?: SpawnResult;
}

const mockSpawnSync = spawnSync as jest.MockedFunction<typeof spawnSync>;
const mockListChangedFiles = listChangedFiles as jest.MockedFunction<typeof listChangedFiles>;

const createMockPresenter = () => ({ progress: jest.fn(), outcome: jest.fn(), note: jest.fn() });

const createSpawnResult = (overrides: Record<string, unknown> = {}): SpawnResult =>
  ({ status: 0, stdout: '[]', stderr: '', ...overrides }) as unknown as SpawnResult;

const createEslintJson = (filePath: string, count: number): string => JSON.stringify([{
  filePath,
  messages: Array.from({ length: count }, (_, index) => ({
    line: index + 1, message: `bad ${index}`, ruleId: 'no-nested-ternary',
  })),
}]);

const createDiff = (file: string, hunk: string): string =>
  [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, `${hunk} context`].join('\n');

const isInstallCall = (call: unknown[]): boolean => call[0] !== 'git' && !String(call[0]).endsWith('eslint');

describe('style check runner', () => {
  let repoDir: string;
  let wfHome: string;
  let capturedConfigs: { path: string; source: string }[];
  const presenter = createMockPresenter();

  const toolDirOf = (): string => path.join(wfHome, 'tools', 'style-check', 'eslint-10.16.0');

  const routeSpawn = (routes: SpawnRoutes = {}): void => {
    mockSpawnSync.mockImplementation(((command: string, args: string[]) => {
      if (command === 'git') return routes.git ?? createSpawnResult({ stdout: '' });
      if (command.endsWith('eslint')) {
        const configPath = args[args.indexOf('-c') + 1];
        capturedConfigs.push({ path: configPath, source: fs.readFileSync(configPath, 'utf8') });
        return routes.eslint ?? createSpawnResult();
      }
      return routes.install ?? createSpawnResult();
    }) as never);
  };

  const realRepoFile = (file: string): string => path.join(fs.realpathSync(repoDir), file);

  const givenChangedFiles = (...files: string[]): void => {
    for (const file of files) fs.writeFileSync(path.join(repoDir, file), 'export const a = 1;\n');
    mockListChangedFiles.mockResolvedValue(new Set([...files, 'deleted.ts', 'README.md']));
  };

  const givenInstalledTool = (): void => {
    const bin = path.join(toolDirOf(), 'node_modules', '.bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'eslint'), '');
    fs.writeFileSync(path.join(toolDirOf(), '.installed'), '');
  };

  const readLog = (): string => {
    const logDir = path.join(wfHome, 'logs');
    if (!fs.existsSync(logDir)) return '';
    return fs.readdirSync(logDir).map(name => fs.readFileSync(path.join(logDir, name), 'utf8')).join('');
  };

  const run = (config: { enabled?: boolean; maxFunctionLines?: number } = { enabled: true }) =>
    runStyleCheck({ repoDir, config, presenter: presenter as unknown as CliPresenter });

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'style-repo-'));
    wfHome = fs.mkdtempSync(path.join(os.tmpdir(), 'style-home-'));
    capturedConfigs = [];
    withEnv({ WF_HOME: wfHome });
    resetStyleCheckInstallFailure();
    routeSpawn();
  });

  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
    jest.clearAllMocks();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(wfHome, { recursive: true, force: true });
  });

  describe('when the check cannot or should not run', () => {
    it.each([
      ['unset', undefined],
      ['without enabled', { maxFunctionLines: 30 }],
      ['enabled false', { enabled: false }],
    ])('skips when the config is %s, without discovering files', async (_label, config) => {
      const outcome = await runStyleCheck({ repoDir, config, presenter: presenter as unknown as CliPresenter });
      expect(outcome).toMatchObject({
        id: 'wf-style', policy: 'enforced', status: 'skipped',
        output: 'not enabled: set stages.implement.styleCheck.enabled to true',
      });
      expect(mockListChangedFiles).not.toHaveBeenCalled();
      expect(mockSpawnSync).not.toHaveBeenCalled();
    });

    it('skips wf tooling files such as wf.config.js, the policy file, dist/ and .wf/', async () => {
      const toolingFiles = ['wf.config.js', 'wf.config.mts', 'dist/main.js', '.wf/state.js'];
      for (const file of toolingFiles) {
        fs.mkdirSync(path.dirname(path.join(repoDir, file)), { recursive: true });
        fs.writeFileSync(path.join(repoDir, file), 'export const a = 1;\n');
      }
      mockListChangedFiles.mockResolvedValue(new Set(toolingFiles));
      const outcome = await run();
      expect(mockListChangedFiles).toHaveBeenCalledTimes(1);
      expect(mockListChangedFiles.mock.calls[0][0]).toBe(repoDir);
      expect(outcome).toMatchObject({ id: 'wf-style', policy: 'enforced', status: 'passed', output: 'no changed source files' });
      expect(mockSpawnSync).not.toHaveBeenCalled();
    });

    it('skips when no changed file is a checkable existing source file', async () => {
      mockListChangedFiles.mockResolvedValue(new Set(['README.md', 'gone.ts']));
      const outcome = await run();
      expect(mockListChangedFiles).toHaveBeenCalledTimes(1);
      expect(mockListChangedFiles.mock.calls[0][0]).toBe(repoDir);
      expect(outcome).toMatchObject({ id: 'wf-style', policy: 'enforced', status: 'passed', output: 'no changed source files' });
      expect(mockSpawnSync).not.toHaveBeenCalled();
    });

    it('reports skipped when changed-file discovery fails', async () => {
      mockListChangedFiles.mockResolvedValue(undefined);
      const outcome = await run();
      expect(outcome).toMatchObject({ id: 'wf-style', policy: 'enforced', status: 'skipped', output: 'changed-file discovery failed' });
      expect(mockListChangedFiles).toHaveBeenCalledTimes(1);
      expect(mockListChangedFiles.mock.calls[0][0]).toBe(repoDir);
      expect(mockSpawnSync).not.toHaveBeenCalled();
    });

    it('returns skipped when git diff fails during changed-file discovery', async () => {
      const actualRouting = jest.requireActual<typeof import('../../integrations/ai/adapters/shared-routing')>(
        '../../integrations/ai/adapters/shared-routing',
      );
      mockListChangedFiles.mockImplementation(actualRouting.listChangedFiles);
      mockExecAsync.mockImplementation((command: string) => command === 'git diff --name-only HEAD'
        ? Promise.reject(new Error('fatal: bad revision HEAD'))
        : Promise.resolve({ stdout: '', stderr: '' }));

      const outcome = await run();

      expect(outcome).toMatchObject({ status: 'skipped', output: 'changed-file discovery failed' });
      expect(mockExecAsync).toHaveBeenCalled();
      expect(mockExecAsync.mock.calls[0][0]).toBe('git diff --name-only HEAD');
    });

    it('skips and logs a failure when the tool install fails', async () => {
      givenChangedFiles('a.ts');
      routeSpawn({ install: createSpawnResult({ status: 1, stderr: 'ENOTFOUND registry' }) });
      const outcome = await run();
      expect(outcome.status).toBe('skipped');
      expect(outcome.output).toContain('npm install failed');
      expect(outcome.output).toContain('ENOTFOUND registry');
      expect(presenter.note).toHaveBeenCalledWith('warning', expect.stringContaining('could not run'), 0);
    });

    it('skips with the spawn error message when the install cannot be spawned', async () => {
      givenChangedFiles('a.ts');
      routeSpawn({ install: createSpawnResult({ status: null, error: new Error('spawn npm ENOENT') }) });
      const outcome = await run();
      expect(outcome.status).toBe('skipped');
      expect(outcome.output).toContain('spawn npm ENOENT');
    });

    it('skips, remembers the failure and does not retry when preparing the tool folder throws', async () => {
      givenChangedFiles('a.ts');
      fs.writeFileSync(path.join(wfHome, 'tools'), 'not a directory');
      const first = await run();
      const second = await run();
      expect(first.status).toBe('skipped');
      expect(first.output).toContain('tool folder setup failed');
      expect(second).toMatchObject({ status: 'skipped', output: first.output });
      expect(mockSpawnSync).not.toHaveBeenCalled();
    });

    it('skips when eslint prints no JSON', async () => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
      routeSpawn({ eslint: createSpawnResult({ status: 2, stdout: '', stderr: 'boom' }) });
      const outcome = await run();
      expect(outcome.status).toBe('skipped');
      expect(outcome.output).toContain('eslint produced no JSON');
    });
  });

  describe('tool installation', () => {
    it.each([
      ['npm', undefined],
      ['yarn', 'yarn.lock'],
      ['pnpm', 'pnpm-lock.yaml'],
      ['bun', 'bun.lock'],
      ['deno', 'deno.lock'],
    ])('installs with %s detected from the repo, in a staging folder', async (packageManager, lockfile) => {
      if (lockfile) fs.writeFileSync(path.join(repoDir, lockfile), '');
      givenChangedFiles('a.ts');
      let stagedManifest = '';
      mockSpawnSync.mockImplementation(((command: string, _args: string[], options: { cwd: string }) => {
        if (command === packageManager) {
          stagedManifest = fs.readFileSync(path.join(options.cwd, 'package.json'), 'utf8');
          return createSpawnResult({ status: 1 });
        }
        return createSpawnResult({ stdout: '' });
      }) as never);
      await run();
      expect(mockSpawnSync).toHaveBeenCalledWith(
        packageManager, ['install'], expect.objectContaining({ cwd: expect.stringContaining(`${toolDirOf()}.tmp-`) }),
      );
      expect(JSON.parse(stagedManifest).dependencies.eslint).toBe('10.16.0');
    });

    it('announces the one-time install before running it', async () => {
      givenChangedFiles('a.ts');
      await run();
      const announcement = presenter.progress.mock.invocationCallOrder[
        presenter.progress.mock.calls.findIndex(([line]) => String(line).includes('one-time'))
      ];
      const installCallIndex = mockSpawnSync.mock.calls.findIndex(isInstallCall);
      expect(announcement).toBeDefined();
      expect(announcement).toBeLessThan(mockSpawnSync.mock.invocationCallOrder[installCallIndex]);
      const announcedLines = presenter.progress.mock.calls.map(([line]) => String(line));
      expect(announcedLines.some(line => line.includes('one-time') && line.includes('up to 5 minutes'))).toBe(true);
      expect(installCallIndex).toBe(0);
      expect(mockSpawnSync.mock.calls[0][0]).toBe('npm');
      expect(mockSpawnSync.mock.calls[0][1]).toEqual(['install']);
      expect(readLog()).toMatch(/style-check\.install-completed durationMs=\d+/);
    });

    it('promotes a successful install and removes the staging folder', async () => {
      givenChangedFiles('a.ts');
      await run();
      expect(fs.existsSync(path.join(toolDirOf(), '.installed'))).toBe(true);
      expect(fs.existsSync(path.join(toolDirOf(), 'package.json'))).toBe(true);
      const siblings = fs.readdirSync(path.dirname(toolDirOf()));
      expect(siblings.filter(name => name.includes('.tmp-'))).toEqual([]);
    });

    it('keeps returning the remembered failure even if a marker appears later', async () => {
      givenChangedFiles('a.ts');
      routeSpawn({ install: createSpawnResult({ status: 1, stderr: 'offline' }) });
      const first = await run();
      givenInstalledTool();
      const second = await run();
      expect(second).toMatchObject({ status: 'skipped', output: first.output });
      expect(mockSpawnSync.mock.calls.filter(isInstallCall)).toHaveLength(1);
    });

    it('uses an install that another run finished while this one was promoting', async () => {
      givenChangedFiles('a.ts');
      const realFs = jest.requireActual<typeof import('node:fs')>('node:fs');
      const rename = jest.spyOn(realFs, 'renameSync').mockImplementation(() => {
        givenInstalledTool();
        throw Object.assign(new Error('ENOTEMPTY'), { code: 'ENOTEMPTY' });
      });
      const outcome = await run();
      expect(outcome.status).toBe('passed');
      expect(rename).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(path.join(toolDirOf(), '.installed'))).toBe(true);
      expect(fs.readdirSync(path.dirname(toolDirOf())).filter(name => name.includes('.tmp-'))).toEqual([]);
    });

    it('moves a stale tool folder aside instead of deleting it in place', async () => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
      fs.rmSync(path.join(toolDirOf(), '.installed'));
      const realFs = jest.requireActual<typeof import('node:fs')>('node:fs');
      const rename = jest.spyOn(realFs, 'renameSync');
      await run();
      const targets = rename.mock.calls.map(call => String(call[1]));
      expect(targets.some(target => target.includes('.stale-'))).toBe(true);
      expect(fs.existsSync(path.join(toolDirOf(), '.installed'))).toBe(true);
      expect(fs.readdirSync(path.dirname(toolDirOf())).filter(name => name.includes('.stale-'))).toEqual([]);
    });

    it('writes the marker in the staging folder before moving it into place', async () => {
      givenChangedFiles('a.ts');
      const realFs = jest.requireActual<typeof import('node:fs')>('node:fs');
      const originalRename = realFs.renameSync;
      const stagedMarkers: boolean[] = [];
      const rename = jest.spyOn(realFs, 'renameSync').mockImplementation((from, to) => {
        stagedMarkers.push(realFs.existsSync(path.join(String(from), '.installed')));
        originalRename(from, to);
      });
      await run();
      expect(rename).toHaveBeenCalledTimes(1);
      expect(String(rename.mock.calls[0][0])).toContain(`${toolDirOf()}.tmp-`);
      expect(rename.mock.calls[0][1]).toBe(toolDirOf());
      expect(stagedMarkers).toEqual([true]);
    });

    it('installs again when the eslint binary exists but the marker does not', async () => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
      fs.rmSync(path.join(toolDirOf(), '.installed'));
      await run();
      expect(mockSpawnSync.mock.calls.filter(isInstallCall)).toHaveLength(1);
      expect(fs.existsSync(path.join(toolDirOf(), '.installed'))).toBe(true);
      expect(fs.existsSync(path.join(toolDirOf(), 'package.json'))).toBe(true);
    });

    it('reuses a tool folder that has the marker', async () => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
      await run();
      expect(mockSpawnSync.mock.calls.filter(isInstallCall)).toHaveLength(0);
      expect(mockSpawnSync.mock.calls.some(call => String(call[0]).endsWith(path.join('.bin', 'eslint')))).toBe(true);
    });

    it('leaves no tool folder after a failed install and does not retry it in the same process', async () => {
      givenChangedFiles('a.ts');
      routeSpawn({ install: createSpawnResult({ status: 1, stderr: 'offline' }) });
      const first = await run();
      const second = await run();
      expect(fs.existsSync(toolDirOf())).toBe(false);
      expect(fs.readdirSync(path.dirname(toolDirOf())).filter(name => name.includes('.tmp-'))).toEqual([]);
      expect(mockSpawnSync.mock.calls.filter(isInstallCall)).toHaveLength(1);
      expect(second).toMatchObject({ status: 'skipped', output: first.output });
    });
  });

  describe('per-run eslint config', () => {
    it('runs eslint with the config lookup disabled on existing source files only', async () => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
      await run({ enabled: true, maxFunctionLines: 55 });
      const eslintCall = mockSpawnSync.mock.calls.find(call => String(call[0]).endsWith('eslint'));
      const [, args, options] = eslintCall ?? [];
      expect(args).toEqual(expect.arrayContaining(['--no-config-lookup', '--format', 'json', 'a.ts']));
      expect(args).not.toContain('deleted.ts');
      expect(args).not.toContain('README.md');
      expect(options).toMatchObject({ cwd: repoDir });
      expect(capturedConfigs[0].source).toContain('"max": 55');
    });

    it('writes a uniquely named config inside the tool folder and deletes it afterwards', async () => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
      await run();
      await run();
      const [first, second] = capturedConfigs;
      expect(path.dirname(first.path)).toBe(toolDirOf());
      expect(path.basename(first.path)).toMatch(/^eslint\.config\.[\da-f-]{36}\.mjs$/);
      expect(second.path).not.toBe(first.path);
      expect(fs.existsSync(first.path)).toBe(false);
      expect(fs.existsSync(second.path)).toBe(false);
    });

    it('deletes the config even when eslint prints no JSON', async () => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
      routeSpawn({ eslint: createSpawnResult({ status: 2, stdout: '' }) });
      await run();
      expect(fs.existsSync(capturedConfigs[0].path)).toBe(false);
    });
  });

  describe('when eslint reports findings', () => {
    it('fails with one file:line rule message line per finding, warnings included', async () => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
      routeSpawn({ eslint: createSpawnResult({ stdout: createEslintJson(realRepoFile('a.ts'), 2) }) });
      const outcome = await run();
      expect(outcome).toMatchObject({ id: 'wf-style', policy: 'enforced', status: 'failed' });
      expect(outcome.output).toBe('a.ts:1 no-nested-ternary bad 0\na.ts:2 no-nested-ternary bad 1');
      expect(presenter.progress).toHaveBeenCalledWith('    a.ts:1 no-nested-ternary bad 0');
    });

    it('fails on a warning-only result even though eslint exits with 0', async () => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
      const warning = { line: 3, ruleId: 'unicorn/prefer-at', severity: 1, message: 'Prefer .at()' };
      const stdout = JSON.stringify([{ filePath: realRepoFile('a.ts'), messages: [warning], warningCount: 1 }]);
      routeSpawn({ eslint: createSpawnResult({ status: 0, stdout }) });
      const outcome = await run();
      expect(outcome).toMatchObject({ id: 'wf-style', policy: 'enforced', status: 'failed' });
      expect(outcome.output).toBe('a.ts:3 unicorn/prefer-at Prefer .at()');
    });

    it('caps the output and says how many findings were left out', async () => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
      const count = STYLE_CHECK_MAX_REPORTED_FINDINGS + 5;
      routeSpawn({ eslint: createSpawnResult({ status: 1, stdout: createEslintJson(realRepoFile('a.ts'), count) }) });
      const outcome = await run();
      expect(outcome.output?.split('\n')).toHaveLength(STYLE_CHECK_MAX_REPORTED_FINDINGS + 1);
      expect(outcome.output?.endsWith('+5 more findings')).toBe(true);
    });

    it('truncates long finding messages', async () => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
      const messages = [{ line: 1, ruleId: 'max-depth', message: 'x'.repeat(500) }];
      routeSpawn({ eslint: createSpawnResult({ stdout: JSON.stringify([{ filePath: realRepoFile('a.ts'), messages }]) }) });
      const outcome = await run();
      expect(outcome.output).toBe(`a.ts:1 max-depth ${'x'.repeat(160)}`);
    });

    it.each([
      "'a' was replaced by 'b'", 'Unknown option x', 'no such file or directory', 'command not found',
    ])('keeps finding text %s from being classified as a broken command', async message => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
      const messages = [{ line: 1, ruleId: 'max-depth', message }];
      routeSpawn({ eslint: createSpawnResult({ stdout: JSON.stringify([{ filePath: realRepoFile('a.ts'), messages }]) }) });
      const outcome = await run();
      expect(isCommandFailure(outcome)).toBe(false);
      expect(outcome.output?.replaceAll(' ', ' ')).toBe(`a.ts:1 max-depth ${message}`);
    });

    it('passes when eslint reports nothing', async () => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
      const outcome = await run();
      expect(outcome.status).toBe('passed');
      expect(presenter.outcome).toHaveBeenCalledWith('success', expect.stringContaining('passed'));
    });

    it('writes started and completed events to the log file', async () => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
      routeSpawn({ eslint: createSpawnResult({ stdout: createEslintJson(realRepoFile('a.ts'), 1) }) });
      await run();
      expect(readLog()).toContain('[style-check] style-check.started files=1');
      expect(readLog()).toMatch(/style-check\.completed findings=1 ignoredExisting=0 durationMs=\d+/);
    });
  });

  describe('when a file already had findings before the agent edited it', () => {
    const expectEslintThenGitCalled = (): void => {
      expect(mockSpawnSync).toHaveBeenCalledTimes(2);
      expect(mockSpawnSync.mock.calls[0][1]).toEqual(
        expect.arrayContaining(['--no-config-lookup', '--format', 'json', 'a.ts']),
      );
      expect(mockSpawnSync.mock.calls[1]).toEqual([
        'git', ['-c', 'core.quotePath=false', 'diff', '-U0', 'HEAD', '--', 'a.ts'], expect.objectContaining({ cwd: repoDir }),
      ]);
      expect(mockListChangedFiles.mock.calls[0][0]).toBe(repoDir);
    };

    const givenAddedLine = (line: number): void => {
      routeSpawn({
        git: createSpawnResult({ stdout: createDiff('a.ts', `@@ -${line},0 +${line},1 @@`) }),
        eslint: createSpawnResult({ stdout: createEslintJson(realRepoFile('a.ts'), 2) }),
      });
    };

    interface SpanFinding {
      hunk: string;
      endLine: number;
      ruleId?: string;
      message?: string;
      line?: number;
    }

    const givenSpanFinding = (finding: SpanFinding): void => {
      const { hunk, endLine, ruleId = FUNCTION_LENGTH_RULE, message = 'too long', line = 2 } = finding;
      const messages = [{ line, endLine, ruleId, message }];
      routeSpawn({
        git: createSpawnResult({ stdout: createDiff('a.ts', hunk) }),
        eslint: createSpawnResult({ stdout: JSON.stringify([{ filePath: realRepoFile('a.ts'), messages }]) }),
      });
    };

    beforeEach(() => {
      givenChangedFiles('a.ts');
      givenInstalledTool();
    });

    it('drops findings outside the added lines and passes', async () => {
      givenAddedLine(5);
      const outcome = await run();
      expectEslintThenGitCalled();
      expect(outcome).toMatchObject({ status: 'passed', output: '' });
      expect(readLog()).toContain('style-check.completed findings=0 ignoredExisting=2');
    });

    it('keeps only the findings on added lines', async () => {
      givenAddedLine(2);
      const outcome = await run();
      expectEslintThenGitCalled();
      expect(outcome).toMatchObject({ status: 'failed', output: 'a.ts:2 no-nested-ternary bad 1' });
      expect(readLog()).toContain('style-check.completed findings=1 ignoredExisting=1');
    });

    it('ignores a function-length finding when a line inside an already too long function was edited', async () => {
      givenSpanFinding({ hunk: '@@ -5,0 +5,1 @@', endLine: 60 });
      const outcome = await run();
      expectEslintThenGitCalled();
      expect(outcome).toMatchObject({ status: 'passed', findingCount: 0, output: '' });
      expect(readLog()).toContain('style-check.completed findings=0 ignoredExisting=1');
    });

    it('keeps a function-length finding when its reported line was added', async () => {
      givenSpanFinding({ hunk: '@@ -2,0 +2,1 @@', endLine: 60 });
      const outcome = await run();
      expectEslintThenGitCalled();
      expect(outcome).toMatchObject({ status: 'failed', output: `a.ts:2 ${FUNCTION_LENGTH_RULE} too long` });
    });

    it('keeps a function-length finding when the function was within the limit before the added lines', async () => {
      givenSpanFinding({ hunk: '@@ -10,0 +10,10 @@', endLine: 45 });
      const outcome = await run();
      expectEslintThenGitCalled();
      expect(outcome).toMatchObject({
        status: 'failed', findingCount: 1, output: `a.ts:2 ${FUNCTION_LENGTH_RULE} too long`,
      });
    });

    it('uses the configured maxFunctionLines when deciding whether the function was already too long', async () => {
      givenSpanFinding({ hunk: '@@ -10,0 +10,10 @@', endLine: 45 });
      const outcome = await run({ enabled: true, maxFunctionLines: 20 });
      expectEslintThenGitCalled();
      expect(outcome).toMatchObject({ status: 'passed', findingCount: 0, output: '' });
    });

    it('ignores a function-length finding without an end line unless its reported line was added', async () => {
      const messages = [{ line: 2, ruleId: FUNCTION_LENGTH_RULE, message: 'too long' }];
      routeSpawn({
        git: createSpawnResult({ stdout: createDiff('a.ts', '@@ -10,0 +10,10 @@') }),
        eslint: createSpawnResult({ stdout: JSON.stringify([{ filePath: realRepoFile('a.ts'), messages }]) }),
      });
      const outcome = await run();
      expectEslintThenGitCalled();
      expect(outcome).toMatchObject({ status: 'passed', findingCount: 0, output: '' });
    });

    describe('reading the rule\'s own line count', () => {
      const ruleMessage = (count: number): string =>
        `Arrow function has too many lines (${count}). Maximum allowed is 40.`;
      const addedLinesHunk = '@@ -10,0 +10,10 @@';
      const reportedFinding = (lines: number): string => `a.ts:1 ${FUNCTION_LENGTH_RULE} ${ruleMessage(lines)}`;

      const writeFunctionSource = (totalLines: number, overrides: Record<number, string> = {}): void => {
        const lines = Array.from({ length: totalLines }, (_, index) => `  total += ${index};`);
        lines[0] = 'export const f = () => {';
        lines[totalLines - 1] = '};';
        for (const [lineNumber, text] of Object.entries(overrides)) lines[Number(lineNumber) - 1] = text;
        fs.writeFileSync(path.join(repoDir, 'a.ts'), `${lines.join('\n')}\n`);
      };

      const lineRange = (from: number, to: number, text: string): Record<number, string> =>
        Object.fromEntries(Array.from({ length: to - from + 1 }, (_, index) => [from + index, text]));

      it('keeps the finding when added code lines took a function with blank lines over the limit', async () => {
        writeFunctionSource(55, lineRange(30, 39, ''));
        givenSpanFinding({ hunk: addedLinesHunk, endLine: 55, line: 1, message: ruleMessage(45) });
        const outcome = await run();
        expectEslintThenGitCalled();
        expect(outcome).toMatchObject({ status: 'failed', findingCount: 1, output: reportedFinding(45) });
      });

      it.each(['', '  // note'])('ignores the finding when the added lines are %j', async addedLineText => {
        writeFunctionSource(55, lineRange(10, 19, addedLineText));
        givenSpanFinding({ hunk: addedLinesHunk, endLine: 55, line: 1, message: ruleMessage(45) });
        const outcome = await run();
        expectEslintThenGitCalled();
        expect(outcome).toMatchObject({ status: 'passed', findingCount: 0, output: '' });
      });

      it('ignores an edit inside a function that was already too long', async () => {
        writeFunctionSource(60);
        givenSpanFinding({ hunk: '@@ -5,0 +5,1 @@', endLine: 60, line: 1, message: ruleMessage(60) });
        const outcome = await run();
        expectEslintThenGitCalled();
        expect(outcome).toMatchObject({ status: 'passed', findingCount: 0, output: '' });
      });

      it('counts every added line and logs a warning when the source file cannot be read', async () => {
        fs.rmSync(path.join(repoDir, 'a.ts'));
        fs.mkdirSync(path.join(repoDir, 'a.ts'));
        givenSpanFinding({ hunk: addedLinesHunk, endLine: 55, line: 1, message: ruleMessage(45) });
        const outcome = await run();
        expectEslintThenGitCalled();
        expect(outcome).toMatchObject({ status: 'failed', findingCount: 1, output: reportedFinding(45) });
        expect(readLog()).toContain('style-check.line-count-unavailable file=a.ts');
      });
    });

    it.each(['max-depth', 'no-nested-ternary'])('decides %s by its reported line alone', async ruleId => {
      givenSpanFinding({ hunk: '@@ -10,0 +10,10 @@', endLine: 45, ruleId });
      const outcome = await run();
      expectEslintThenGitCalled();
      expect(outcome).toMatchObject({ status: 'passed', output: '' });
    });

    it('reports the number of kept findings even when the output is capped', async () => {
      const count = STYLE_CHECK_MAX_REPORTED_FINDINGS + 5;
      routeSpawn({ eslint: createSpawnResult({ stdout: createEslintJson(realRepoFile('a.ts'), count) }) });
      const outcome = await run();
      expectEslintThenGitCalled();
      expect(outcome).toMatchObject({ status: 'failed', findingCount: count });
      expect(outcome.output?.split('\n')).toHaveLength(STYLE_CHECK_MAX_REPORTED_FINDINGS + 1);
    });

    it('keeps every finding of an untracked file', async () => {
      routeSpawn({ eslint: createSpawnResult({ stdout: createEslintJson(realRepoFile('a.ts'), 2) }) });
      const outcome = await run();
      expectEslintThenGitCalled();
      expect(outcome.output?.split('\n')).toHaveLength(2);
      expect(readLog()).toContain('ignoredExisting=0');
    });

    it('keeps every finding and logs the reason when git diff fails', async () => {
      routeSpawn({
        git: createSpawnResult({ status: 128, stderr: 'fatal: bad revision HEAD' }),
        eslint: createSpawnResult({ stdout: createEslintJson(realRepoFile('a.ts'), 2) }),
      });
      const outcome = await run();
      expectEslintThenGitCalled();
      expect(outcome.output?.split('\n')).toHaveLength(2);
      expect(readLog()).toContain('style-check.diff-unavailable reason=git diff exit=128 fatal: bad revision HEAD');
    });

    it('asks git for the diff of the checked files only', async () => {
      givenAddedLine(1);
      await run();
      expectEslintThenGitCalled();
    });
  });
});
