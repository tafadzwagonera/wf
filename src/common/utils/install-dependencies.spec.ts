import { execSync, spawnSync } from 'child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { installDependencies, isPackageManagerAvailable, runDependencyInstallForVerification } from './install-dependencies';
import { recordPackageManagerChoice, resetPackageManagerChoices } from './package-manager-run-state';
import type { ProjectRoot, ProjectRoots } from './resolve-project-roots';
import { resolveProjectRoots } from './resolve-project-roots';
import { verifyPackageManager } from './verify-package-manager';
import { restoreEnv, withEnv } from '../testing/env';
import { detectPackageManager } from './detect-repo-conventions';
import type { PackageManager } from './detect-repo-conventions';

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  exec: jest.fn(),
  execFile: jest.fn(),
  execFileSync: jest.fn(),
  execSync: jest.fn(),
  spawn: jest.fn(),
  spawnSync: jest.fn(),
}));
jest.mock('node:fs', () => ({
  ...jest.requireActual('node:fs'),
  existsSync: jest.fn(),
}));
jest.mock('./detect-repo-conventions');
jest.mock('./resolve-project-roots');
jest.mock('./verify-package-manager');

const mockExecSync = execSync as jest.MockedFunction<typeof execSync>;
const mockSpawnSync = spawnSync as jest.MockedFunction<typeof spawnSync>;
const mockExistsSync = fs.existsSync as jest.MockedFunction<typeof fs.existsSync>;
const mockDetectPackageManager = detectPackageManager as jest.MockedFunction<typeof detectPackageManager>;
const mockResolveProjectRoots = resolveProjectRoots as jest.MockedFunction<typeof resolveProjectRoots>;
const mockVerifyPackageManager = verifyPackageManager as jest.MockedFunction<typeof verifyPackageManager>;

const REPO_DIR = '/fake/repo';

const createMockNodeRoots = (overrides: Partial<ProjectRoot> = {}): ProjectRoots => {
  const primary: ProjectRoot = { dir: REPO_DIR, ecosystem: 'node', source: 'start-dir', ...overrides };
  return { gitRoot: REPO_DIR, projects: [primary], primary };
};

describe('installDependencies', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExistsSync.mockReturnValue(true);
    mockResolveProjectRoots.mockReturnValue(createMockNodeRoots());
    mockVerifyPackageManager.mockReturnValue({ ok: true, version: '1.0.0' });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetPackageManagerChoices();
  });

  it('returns a warning instead of throwing when the package manager is missing', async () => {
    mockDetectPackageManager.mockReturnValue('yarn');
    mockVerifyPackageManager.mockReturnValue({ ok: false, reason: 'missing', detail: 'yarn was not found on PATH' });

    const result = await installDependencies(REPO_DIR);

    expect(result).toMatchObject({
      success: false, packageManager: 'yarn', warning: 'yarn was not found on PATH; skipping dependency install',
    });
    expect(mockExecSync).not.toHaveBeenCalled();
    expect(mockVerifyPackageManager.mock.calls[0][0]).toEqual({ packageManager: 'yarn', projectRoot: REPO_DIR });
  });

  it('skips with the version mismatch reason instead of running the wrong tool', async () => {
    mockDetectPackageManager.mockReturnValue('yarn');
    mockVerifyPackageManager.mockReturnValue({ ok: false, reason: 'version-mismatch', detail: 'yarn 4 but package.json declares 1' });

    const result = await installDependencies(REPO_DIR);

    expect(result).toMatchObject({ success: false, warning: expect.stringContaining('package.json declares 1') });
    expect(mockExecSync).not.toHaveBeenCalled();
  });

  it('skips with the recorded reason when the user declined to install a package manager', async () => {
    mockDetectPackageManager.mockReturnValue('yarn');
    recordPackageManagerChoice(REPO_DIR, { status: 'unavailable', packageManager: 'yarn', reason: 'yarn is not installed' });

    const result = await installDependencies(REPO_DIR);

    expect(result).toMatchObject({ success: false, warning: 'yarn is not installed; skipping dependency install' });
    expect(mockVerifyPackageManager).not.toHaveBeenCalled();
    expect(mockExecSync).not.toHaveBeenCalled();
  });

  it('installs in the workspace root when the project is a workspace member', async () => {
    mockDetectPackageManager.mockReturnValue('yarn');
    mockResolveProjectRoots.mockReturnValue(createMockNodeRoots({ dir: `${REPO_DIR}/packages/fe`, workspaceRoot: REPO_DIR }));
    mockExecSync.mockReturnValue(Buffer.from(''));

    await installDependencies(`${REPO_DIR}/packages/fe`);

    expect(mockExecSync).toHaveBeenCalledTimes(1);
    expect(mockExecSync.mock.calls[0][1]).toMatchObject({ cwd: REPO_DIR });
    expect(mockVerifyPackageManager.mock.calls[0][0]).toMatchObject({ projectRoot: REPO_DIR });
  });

  it('returns success when the install command exits cleanly', async () => {
    mockDetectPackageManager.mockReturnValue('npm');
    mockExecSync.mockReturnValue(Buffer.from(''));

    const result = await installDependencies(REPO_DIR);

    expect(result).toEqual({ packageManager: 'npm', success: true });
  });

  it('returns a warning instead of throwing when the install command fails', async () => {
    mockDetectPackageManager.mockReturnValue('npm');
    mockExecSync.mockImplementationOnce(() => {
      throw new Error('lockfile out of date');
    });

    const result = await installDependencies(REPO_DIR);

    expect(result).toMatchObject({ success: false, packageManager: 'npm', warning: expect.stringContaining('npm ci') });
  });

  it.each([
    ['bun' as const, 'bun install'],
    ['deno' as const, 'deno install'],
    ['pnpm' as const, 'pnpm install --frozen-lockfile'],
    ['npm' as const, 'npm ci'],
  ])('runs %s via "%s"', async (packageManager, expectedCommand) => {
    mockDetectPackageManager.mockReturnValue(packageManager);
    mockExecSync.mockReturnValue(Buffer.from(''));

    await installDependencies(REPO_DIR);

    expect(mockExecSync).toHaveBeenNthCalledWith(1, expectedCommand, expect.objectContaining({ cwd: REPO_DIR }));
  });

  it.each([
    ['1.22.22', 'yarn install --frozen-lockfile'],
    ['4.5.0', 'yarn install --immutable'],
  ])('runs yarn %s via "%s"', async (yarnVersion, expectedCommand) => {
    mockDetectPackageManager.mockReturnValue('yarn');
    mockVerifyPackageManager.mockReturnValue({ ok: true, version: yarnVersion });
    mockExecSync.mockReturnValue(Buffer.from(''));

    await installDependencies(REPO_DIR);

    expect(mockExecSync).toHaveBeenNthCalledWith(1, expectedCommand, expect.objectContaining({ cwd: REPO_DIR }));
  });

  it('passes no timeout to the install execSync call', async () => {
    mockDetectPackageManager.mockReturnValue('npm');
    mockExecSync.mockReturnValue(Buffer.from(''));

    await installDependencies(REPO_DIR);

    expect(mockExecSync.mock.calls[0][1]).not.toHaveProperty('timeout');
  });

  it('skips the install without invoking a package manager when there is no package.json', async () => {
    mockDetectPackageManager.mockReturnValue('npm');
    mockExistsSync.mockReturnValue(false);

    const result = await installDependencies(REPO_DIR);

    expect(result).toEqual({ packageManager: 'npm', success: true, skipped: true });
    expect(mockExecSync).not.toHaveBeenCalled();
  });
});

describe('isPackageManagerAvailable', () => {
  let binDir: string;

  beforeEach(() => {
    binDir = jest.requireActual<typeof import('node:fs')>('node:fs').mkdtempSync(`${os.tmpdir()}/wf-pm-bin-`);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    restoreEnv();
    jest.requireActual<typeof import('node:fs')>('node:fs').rmSync(binDir, { recursive: true, force: true });
  });

  it('sees an executable only after its directory is on PATH', () => {
    const actualFs = jest.requireActual<typeof import('node:fs')>('node:fs');
    actualFs.writeFileSync(`${binDir}/wf-fake-pm`, '#!/bin/sh\n', { mode: 0o755 });
    withEnv({ PATH: '/nonexistent-wf-path' });

    expect(isPackageManagerAvailable('wf-fake-pm' as PackageManager)).toBe(false);

    withEnv({ PATH: `${binDir}:/nonexistent-wf-path` });

    expect(isPackageManagerAvailable('wf-fake-pm' as PackageManager)).toBe(true);
  });
});

describe('runDependencyInstallForVerification', () => {
  const options = { timeoutMs: 1234, maxOutputBytes: 8 };

  beforeEach(() => {
    jest.clearAllMocks();
    mockExistsSync.mockReturnValue(true);
    mockDetectPackageManager.mockReturnValue('yarn');
    mockResolveProjectRoots.mockReturnValue(createMockNodeRoots());
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetPackageManagerChoices();
  });

  it('reports not-run with the recorded reason when no package manager was installed', () => {
    recordPackageManagerChoice(REPO_DIR, { status: 'unavailable', packageManager: 'yarn', reason: 'yarn is not installed' });

    const result = runDependencyInstallForVerification(REPO_DIR, options);

    expect(result.result).toMatchObject({ status: 'not-run', reason: 'yarn is not installed' });
    expect(mockSpawnSync).not.toHaveBeenCalled();
  });

  it('runs yarn with executable arguments and bounded command options', () => {
    mockSpawnSync
      .mockReturnValueOnce({ status: 0, signal: null, stdout: '1.0.0', stderr: '' } as ReturnType<typeof spawnSync>)
      .mockReturnValueOnce({ status: 0, signal: null, stdout: 'installed', stderr: '' } as ReturnType<typeof spawnSync>);

    const result = runDependencyInstallForVerification(REPO_DIR, options);

    expect(result).toMatchObject({ packageManager: 'yarn', result: { status: 'passed', command: 'yarn install --frozen-lockfile' } });
    expect(mockSpawnSync).toHaveBeenNthCalledWith(1, 'yarn', ['--version'], expect.objectContaining({ cwd: REPO_DIR, timeout: 1234, maxBuffer: 8 }));
    expect(mockSpawnSync).toHaveBeenNthCalledWith(2, 'yarn', ['install', '--frozen-lockfile'], expect.objectContaining({ cwd: REPO_DIR }));
  });

  it('uses --immutable for yarn 2 and newer', () => {
    mockSpawnSync
      .mockReturnValueOnce({ status: 0, signal: null, stdout: '4.5.0\n', stderr: '' } as ReturnType<typeof spawnSync>)
      .mockReturnValueOnce({ status: 0, signal: null, stdout: '', stderr: '' } as ReturnType<typeof spawnSync>);

    const result = runDependencyInstallForVerification(REPO_DIR, options);

    expect(result.result.command).toBe('yarn install --immutable');
    expect(mockSpawnSync).toHaveBeenNthCalledWith(2, 'yarn', ['install', '--immutable'], expect.any(Object));
  });

  it.each([
    ['bun' as const, ['install']],
    ['pnpm' as const, ['install', '--frozen-lockfile']],
    ['yarn' as const, ['install', '--frozen-lockfile']],
    ['npm' as const, ['ci']],
  ])('uses the expected %s install arguments', (packageManager, expectedArguments) => {
    mockDetectPackageManager.mockReturnValue(packageManager);
    mockSpawnSync.mockReturnValue({ status: 0, signal: null, stdout: '', stderr: '' } as ReturnType<typeof spawnSync>);

    runDependencyInstallForVerification(REPO_DIR, options);

    expect(mockSpawnSync).toHaveBeenNthCalledWith(2, packageManager, expectedArguments, expect.any(Object));
  });

  it('returns not-run without installing when the package manager is unavailable', () => {
    mockSpawnSync.mockReturnValue({ status: null, signal: null, stdout: '', stderr: 'not found', error: new Error('ENOENT') } as ReturnType<typeof spawnSync>);

    const result = runDependencyInstallForVerification(REPO_DIR, options);

    expect(result.result).toMatchObject({ status: 'not-run', reason: 'ENOENT', output: 'not foun' });
    expect(mockSpawnSync).toHaveBeenCalledTimes(1);
  });

  it('reports a timed out installation as not-run', () => {
    mockSpawnSync
      .mockReturnValueOnce({ status: 0, signal: null, stdout: '', stderr: '' } as ReturnType<typeof spawnSync>)
      .mockReturnValueOnce({
        status: null, signal: 'SIGTERM', stdout: '', stderr: '',
        error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
      } as unknown as ReturnType<typeof spawnSync>);

    const result = runDependencyInstallForVerification(REPO_DIR, options);

    expect(result.result).toMatchObject({ status: 'not-run', signal: 'SIGTERM', reason: 'Dependency install timed out' });
  });

  it('truncates combined install diagnostics and preserves a nonzero exit code', () => {
    mockSpawnSync
      .mockReturnValueOnce({ status: 0, signal: null, stdout: '', stderr: '' } as ReturnType<typeof spawnSync>)
      .mockReturnValueOnce({ status: 2, signal: null, stdout: 'abcdefgh', stderr: 'ijklmnop' } as ReturnType<typeof spawnSync>);

    const result = runDependencyInstallForVerification(REPO_DIR, options);

    expect(result.result).toMatchObject({ status: 'not-run', exitCode: 2, output: 'abcdefgh', reason: 'Dependency install failed' });
  });

  it('skips the install without spawning a process when there is no package.json', () => {
    mockExistsSync.mockReturnValue(false);

    const result = runDependencyInstallForVerification(REPO_DIR, options);

    expect(result).toMatchObject({
      packageManager: 'yarn',
      result: { command: 'yarn install --frozen-lockfile', status: 'not-run', reason: 'No package.json found; skipping dependency install' },
    });
    expect(mockSpawnSync).not.toHaveBeenCalled();
  });
});
