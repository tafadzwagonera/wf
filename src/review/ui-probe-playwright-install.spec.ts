import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { restoreEnv, withEnv } from '../common/testing/env';
import {
  ensurePlaywrightReady,
  reinstallPlaywright,
  type PlaywrightSetupDeps,
  type RunCommandParams,
} from './ui-probe-playwright-install';

jest.mock('node:os', () => {
  const actualOs = jest.requireActual<typeof import('node:os')>('node:os');
  return { ...actualOs, homedir: jest.fn() };
});

const PINNED_VERSION = '9.9.9';

describe('ui-probe-playwright-install', () => {
  let homeDir: string;
  let playwrightRoot: string;
  let mockRunCommand: jest.Mock<Promise<void>, [RunCommandParams]>;

  const writeInstalledPackage = (version: string): void => {
    fs.mkdirSync(path.join(playwrightRoot, 'node_modules', 'playwright'), { recursive: true });
    fs.writeFileSync(path.join(playwrightRoot, 'node_modules', 'playwright', 'package.json'), '{}');
    fs.writeFileSync(versionFile(), version);
  };

  const versionFile = (): string => path.join(playwrightRoot, '.wf-playwright-version');

  const createMockDeps = (overrides: Partial<PlaywrightSetupDeps> = {}): Partial<PlaywrightSetupDeps> => ({
    runCommand: mockRunCommand,
    findOnPath: tool => `/usr/bin/${tool}`,
    resolveChromiumPath: () => (fs.existsSync(versionFile()) ? '/cache/chromium' : undefined),
    readPinnedVersion: () => PINNED_VERSION,
    lockPollIntervalMs: 5,
    lockWaitTimeoutMs: 2000,
    ...overrides,
  });

  const installedCommands = (): string[] => {
    expect(mockRunCommand).toHaveBeenCalled();
    return mockRunCommand.mock.calls.map(([call]) => `${call.command} ${call.args.join(' ')}`);
  };

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'playwright-install-'));
    playwrightRoot = path.join(homeDir, '.wf', 'playwright');
    jest.mocked(os.homedir).mockReturnValue(homeDir);
    withEnv({ WF_SKIP_PLAYWRIGHT_INSTALL: undefined, PLAYWRIGHT_BROWSERS_PATH: undefined });
    mockRunCommand = jest.fn(async ({ command, cwd }: RunCommandParams) => {
      if (command !== 'npm') return;
      fs.mkdirSync(path.join(cwd, 'node_modules', 'playwright'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'node_modules', 'playwright', 'package.json'), '{}');
    });
  });

  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  describe('when the install directory is missing', () => {
    it('runs npm install then the chromium install in the wf-owned directory and records the version', async () => {
      const onInstalling = jest.fn();

      const result = await ensurePlaywrightReady({ deps: createMockDeps(), onInstalling });

      expect(result).toEqual({ ok: true, playwrightRoot, reason: 'missing', version: PINNED_VERSION });
      expect(installedCommands()).toEqual([
        'npm install --no-package-lock --no-audit --no-fund',
        'npx playwright install chromium',
      ]);
      expect(mockRunCommand.mock.calls.map(([call]) => call.cwd)).toEqual([playwrightRoot, playwrightRoot]);
      for (const [call] of mockRunCommand.mock.calls) {
        expect(Object.keys(call).sort()).toEqual(['args', 'command', 'cwd']);
        expect(call.args.join(' ')).not.toContain('PLAYWRIGHT_BROWSERS_PATH');
      }
      expect(fs.readFileSync(versionFile(), 'utf8')).toBe(PINNED_VERSION);
      expect(JSON.parse(fs.readFileSync(path.join(playwrightRoot, 'package.json'), 'utf8')).dependencies)
        .toEqual({ playwright: PINNED_VERSION });
      expect(onInstalling).toHaveBeenCalledTimes(1);
      expect(onInstalling.mock.calls[0]).toEqual([PINNED_VERSION]);
    });
  });

  describe('when the install is current', () => {
    it('installs nothing and reports current', async () => {
      writeInstalledPackage(PINNED_VERSION);
      const onInstalling = jest.fn();

      const result = await ensurePlaywrightReady({ deps: createMockDeps(), onInstalling });

      expect(result).toMatchObject({ ok: true, reason: 'current' });
      expect(mockRunCommand).not.toHaveBeenCalled();
      expect(onInstalling).not.toHaveBeenCalled();
    });
  });

  describe('when wf was upgraded', () => {
    it('reinstalls the package and browser for a version mismatch', async () => {
      writeInstalledPackage('1.0.0');

      const result = await ensurePlaywrightReady({ deps: createMockDeps() });

      expect(result).toMatchObject({ ok: true, reason: 'version-mismatch' });
      expect(installedCommands()).toEqual([
        'npm install --no-package-lock --no-audit --no-fund',
        'npx playwright install chromium',
      ]);
      expect(fs.readFileSync(versionFile(), 'utf8')).toBe(PINNED_VERSION);
    });
  });

  describe('when only the browser is gone', () => {
    it('runs only the chromium install', async () => {
      writeInstalledPackage(PINNED_VERSION);

      const result = await ensurePlaywrightReady({
        deps: createMockDeps({ resolveChromiumPath: () => undefined }),
      });

      expect(result).toMatchObject({ ok: true, reason: 'browser-missing' });
      expect(installedCommands()).toEqual(['npx playwright install chromium']);
    });
  });

  describe('when the Playwright package is gone but the version marker remains', () => {
    it('runs the full routine instead of only the browser install', async () => {
      fs.mkdirSync(playwrightRoot, { recursive: true });
      fs.writeFileSync(versionFile(), PINNED_VERSION);

      const result = await ensurePlaywrightReady({ deps: createMockDeps() });

      expect(result).toMatchObject({ ok: true, reason: 'missing' });
      expect(installedCommands()).toEqual([
        'npm install --no-package-lock --no-audit --no-fund',
        'npx playwright install chromium',
      ]);
    });
  });

  describe('when the install fails', () => {
    it('returns the npm error as a skip reason and leaves no version file', async () => {
      mockRunCommand.mockRejectedValueOnce(new Error('npm ERR! network offline'));

      const result = await ensurePlaywrightReady({ deps: createMockDeps() });

      expect(result.ok).toBe(false);
      expect(!result.ok && result.reason).toContain('npm ERR! network offline');
      expect(mockRunCommand).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(versionFile())).toBe(false);
      expect(fs.existsSync(path.join(playwrightRoot, '.install.lock'))).toBe(false);
    });

    it('names npm when it is not on PATH and runs nothing', async () => {
      const result = await ensurePlaywrightReady({
        deps: createMockDeps({ findOnPath: tool => (tool === 'npm' ? undefined : `/usr/bin/${tool}`) }),
      });

      expect(result.ok).toBe(false);
      expect(!result.ok && result.reason).toContain('npm was not found on PATH');
      expect(mockRunCommand).not.toHaveBeenCalled();
    });

    it('returns a timeout skip reason when a stale lock never clears', async () => {
      fs.mkdirSync(playwrightRoot, { recursive: true });
      fs.writeFileSync(path.join(playwrightRoot, '.install.lock'), '');

      const result = await ensurePlaywrightReady({ deps: createMockDeps({ lockWaitTimeoutMs: 30 }) });

      expect(result.ok).toBe(false);
      expect(!result.ok && result.reason).toContain('timed out waiting for');
      expect(mockRunCommand).not.toHaveBeenCalled();
    });
  });

  describe('when a command hangs', () => {
    it('cuts it off at the install timeout and reports a timeout skip reason', async () => {
      mockRunCommand.mockImplementation(() => new Promise<void>(() => undefined));

      const result = await ensurePlaywrightReady({ deps: createMockDeps({ commandTimeoutMs: 20 }) });

      expect(result.ok).toBe(false);
      expect(!result.ok && result.reason).toContain('timed out');
      expect(mockRunCommand).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(path.join(playwrightRoot, '.install.lock'))).toBe(false);
    });
  });

  describe('when another wf install holds the lock', () => {
    it('reports the lock path once while waiting', async () => {
      fs.mkdirSync(playwrightRoot, { recursive: true });
      const lockPath = path.join(playwrightRoot, '.install.lock');
      fs.writeFileSync(lockPath, '');
      const onWaitingForLock = jest.fn();

      await ensurePlaywrightReady({ deps: createMockDeps({ lockWaitTimeoutMs: 40 }), onWaitingForLock });

      expect(onWaitingForLock).toHaveBeenCalledTimes(1);
      expect(onWaitingForLock.mock.calls[0]).toEqual([lockPath]);
    });

    it('removes a lock older than the stale threshold and installs', async () => {
      fs.mkdirSync(playwrightRoot, { recursive: true });
      const lockPath = path.join(playwrightRoot, '.install.lock');
      fs.writeFileSync(lockPath, '');
      const thirtyOneMinutesAgo = new Date(Date.now() - 31 * 60_000);
      fs.utimesSync(lockPath, thirtyOneMinutesAgo, thirtyOneMinutesAgo);
      const onWaitingForLock = jest.fn();

      const result = await ensurePlaywrightReady({ deps: createMockDeps(), onWaitingForLock });

      expect(result).toMatchObject({ ok: true, reason: 'missing' });
      expect(mockRunCommand).toHaveBeenCalledTimes(2);
      expect(mockRunCommand.mock.calls[0][0].command).toBe('npm');
      expect(mockRunCommand.mock.calls[1][0].command).toBe('npx');
      expect(onWaitingForLock).toHaveBeenCalledTimes(1);
      expect(onWaitingForLock.mock.calls[0]).toEqual([lockPath]);
      expect(fs.existsSync(lockPath)).toBe(false);
    });

    it('keeps a lock younger than the combined command timeouts', async () => {
      fs.mkdirSync(playwrightRoot, { recursive: true });
      const lockPath = path.join(playwrightRoot, '.install.lock');
      fs.writeFileSync(lockPath, '');
      const twentyFiveMinutesAgo = new Date(Date.now() - 25 * 60_000);
      fs.utimesSync(lockPath, twentyFiveMinutesAgo, twentyFiveMinutesAgo);

      const result = await ensurePlaywrightReady({
        deps: createMockDeps({ lockWaitTimeoutMs: 50, lockPollIntervalMs: 10 }),
      });

      expect(result.ok).toBe(false);
      expect(!result.ok && result.reason).toContain('timed out waiting for');
      expect(fs.existsSync(lockPath)).toBe(true);
      expect(mockRunCommand).not.toHaveBeenCalled();
    });
  });

  describe('when two reviews start together', () => {
    it('installs once and the second caller finds it current', async () => {
      const deps = createMockDeps();
      const onWaitingForLock = jest.fn();

      const results = await Promise.all([
        ensurePlaywrightReady({ deps }),
        ensurePlaywrightReady({ deps, onWaitingForLock }),
      ]);

      expect(onWaitingForLock).toHaveBeenCalledTimes(1);
      expect(onWaitingForLock.mock.calls[0]).toEqual([path.join(playwrightRoot, '.install.lock')]);

      expect(results.map(result => result.ok && result.reason).sort()).toEqual(['current', 'missing']);
      expect(mockRunCommand).toHaveBeenCalledTimes(2);
      expect(installedCommands().filter(command => command.startsWith('npm install'))).toHaveLength(1);
      expect(installedCommands()).toEqual([
        'npm install --no-package-lock --no-audit --no-fund',
        'npx playwright install chromium',
      ]);
    });
  });

  describe('when installs are skipped by environment', () => {
    it('announces the install, installs nothing and reports the skip for a review', async () => {
      withEnv({ WF_SKIP_PLAYWRIGHT_INSTALL: '1' });
      const onInstalling = jest.fn();

      const result = await ensurePlaywrightReady({ deps: createMockDeps(), onInstalling });

      expect(result.ok).toBe(false);
      expect(!result.ok && result.reason).toContain('WF_SKIP_PLAYWRIGHT_INSTALL=1');
      expect(onInstalling).toHaveBeenCalledTimes(1);
      expect(mockRunCommand).not.toHaveBeenCalled();
    });

    it('leaves the directory untouched for setup', async () => {
      withEnv({ WF_SKIP_PLAYWRIGHT_INSTALL: '1' });
      fs.mkdirSync(playwrightRoot, { recursive: true });
      fs.writeFileSync(versionFile(), '1.0.0');

      const result = await reinstallPlaywright({ deps: createMockDeps() });

      expect(result.ok).toBe(false);
      expect(mockRunCommand).not.toHaveBeenCalled();
      expect(fs.readFileSync(versionFile(), 'utf8')).toBe('1.0.0');
    });
  });

  describe('when setup reinstalls from scratch', () => {
    it('wipes the old contents and runs the full routine again', async () => {
      fs.mkdirSync(path.join(playwrightRoot, 'node_modules', 'stale'), { recursive: true });
      fs.writeFileSync(versionFile(), '1.0.0');

      const result = await reinstallPlaywright({ deps: createMockDeps() });

      expect(result).toMatchObject({ ok: true, version: PINNED_VERSION });
      expect(fs.existsSync(path.join(playwrightRoot, 'node_modules', 'stale'))).toBe(false);
      expect(fs.readFileSync(versionFile(), 'utf8')).toBe(PINNED_VERSION);
      expect(installedCommands()).toEqual([
        'npm install --no-package-lock --no-audit --no-fund',
        'npx playwright install chromium',
      ]);
    });
  });
});
