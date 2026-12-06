import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { UserCancelledError, ValidationError } from '../errors/app.error';
import { appendToLogFile } from '../logger/log-file-writer';
import type { CliPresenter } from '../presentation/cli-presenter.service';
import { restoreEnv, withEnv } from '../testing/env';
import { asPromptService, createMockPromptService } from '../testing/prompt-service';
import { runDependencyInstallForVerification } from './install-dependencies';
import { detectRepoConventions } from './detect-repo-conventions';
import { createPackageManagerPrompts, ensurePackageManagerAvailable } from './ensure-package-manager-available';
import { installPackageManager } from './install-package-manager';
import { getPackageManagerChoice, resetPackageManagerChoices } from './package-manager-run-state';
import { registerSigintHandler } from './sigint-registry';
import { verifyPackageManager } from './verify-package-manager';

jest.mock('../logger/log-file-writer', () => ({ appendToLogFile: jest.fn() }));
jest.mock('./verify-package-manager');
jest.mock('./package-manager-install-lock', () => ({ acquirePackageManagerInstallLock: jest.fn().mockResolvedValue(jest.fn()) }));
jest.mock('./sigint-registry');
jest.mock('./install-package-manager', () => ({
  ...jest.requireActual('./install-package-manager'),
  installPackageManager: jest.fn(),
  refreshPathAfterInstall: jest.fn().mockReturnValue([]),
}));

const mockChooseInstall = jest.fn();
const mockConfirmPin = jest.fn();
const prompts = { chooseInstall: mockChooseInstall, confirmPin: mockConfirmPin };
const mockVerify = verifyPackageManager as jest.MockedFunction<typeof verifyPackageManager>;
const mockInstall = installPackageManager as jest.MockedFunction<typeof installPackageManager>;
const mockRegisterSigint = registerSigintHandler as jest.MockedFunction<typeof registerSigintHandler>;
const mockAppendToLogFile = appendToLogFile as jest.MockedFunction<typeof appendToLogFile>;

const missing = { ok: false, reason: 'missing', detail: 'not found' } as const;

let repoDir: string;
const originalTty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };

const setTty = (value: boolean): void => {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value, configurable: true });
};

const writePackageJson = (content: string): string => {
  const file = path.join(repoDir, 'package.json');
  fs.writeFileSync(file, content);
  return file;
};

const expectChoicePromptOnce = (detected: string, others: string[]): void => {
  expect(mockChooseInstall).toHaveBeenCalledTimes(1);
  const [question] = mockChooseInstall.mock.calls[0];
  expect(question.message).toContain(`(${detected} declared by`);
  expect(question.defaultValue).toBe(detected);
  expect(question.choices.map((choice: { value: string }) => choice.value)).toEqual([detected, ...others, 'none']);
};

describe('ensurePackageManagerAvailable', () => {
  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-ensure-'));
    fs.mkdirSync(path.join(repoDir, '.git'));
    jest.clearAllMocks();
    mockChooseInstall.mockReset();
    mockConfirmPin.mockReset();
    mockVerify.mockReset();
    mockRegisterSigint.mockReturnValue(jest.fn());
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    setTty(false);
    writePackageJson(JSON.stringify({ name: 'app', packageManager: 'yarn@1.22.22' }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    restoreEnv();
    resetPackageManagerChoices();
    Object.defineProperty(process.stdin, 'isTTY', { value: originalTty.stdin, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: originalTty.stdout, configurable: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('does nothing for a directory with no Node project', async () => {
    fs.rmSync(path.join(repoDir, 'package.json'));

    expect(await ensurePackageManagerAvailable({ repoDir, prompts })).toEqual({ status: 'not-applicable' });
    expect(mockVerify).not.toHaveBeenCalled();
  });

  it('returns available without prompting when the package manager runs', async () => {
    mockVerify.mockReturnValue({ ok: true, version: '1.22.22' });
    setTty(true);

    expect(await ensurePackageManagerAvailable({ repoDir, prompts })).toEqual({
      status: 'available', packageManager: 'yarn', version: '1.22.22',
    });
    expect(mockChooseInstall).not.toHaveBeenCalled();
  });

  it('records a different-major version mismatch so later stages skip with its reason', async () => {
    const detail = 'yarn 4.0.0 is installed but package.json declares 1.22.22';
    mockVerify.mockReturnValue({ ok: false, reason: 'version-mismatch', detail });
    setTty(true);

    const outcome = await ensurePackageManagerAvailable({ repoDir, prompts });

    expect(outcome).toEqual({ status: 'unavailable', packageManager: 'yarn', reason: detail });
    expect(mockChooseInstall).not.toHaveBeenCalled();
    expect(getPackageManagerChoice(repoDir)).toEqual({ status: 'unavailable', packageManager: 'yarn', reason: detail });
  });

  it('treats a failed probe as available with a logged warning and records no choice', async () => {
    mockVerify.mockReturnValue({ ok: false, reason: 'failed', detail: 'yarn --version failed: timed out' });
    setTty(true);

    const outcome = await ensurePackageManagerAvailable({ repoDir, prompts });

    expect(outcome).toEqual({ status: 'available', packageManager: 'yarn' });
    expect(mockChooseInstall).not.toHaveBeenCalled();
    expect(mockAppendToLogFile.mock.calls).toContainEqual([
      'WARN', expect.stringContaining('package-manager.probe-failed'), 'detect',
    ]);
    expect(getPackageManagerChoice(repoDir)).toBeUndefined();
  });

  it('answers a repeat call from the recorded choice without probing or prompting again', async () => {
    mockVerify.mockReturnValue(missing);
    setTty(true);
    mockChooseInstall.mockResolvedValueOnce('none');

    const first = await ensurePackageManagerAvailable({ repoDir, prompts });
    const probesAfterFirst = mockVerify.mock.calls.length;
    const second = await ensurePackageManagerAvailable({ repoDir, prompts });

    expect(mockVerify.mock.calls).toHaveLength(probesAfterFirst);
    expect(mockChooseInstall.mock.calls).toHaveLength(1);
    expect(second).toEqual(first);
  });

  it('skips the prompt when another run installed the tool while waiting for the lock', async () => {
    mockVerify.mockReturnValueOnce(missing).mockReturnValueOnce({ ok: true, version: '1.22.22' });
    setTty(true);

    const outcome = await ensurePackageManagerAvailable({ repoDir, prompts });

    expect(outcome).toMatchObject({ status: 'available', version: '1.22.22' });
    expect(mockChooseInstall).not.toHaveBeenCalled();
    expect(mockInstall).not.toHaveBeenCalled();
  });

  it.each([
    ['silent', true, true],
    ['non-TTY', false, false],
  ])('never prompts when %s, logs one WARN and continues without a package manager', async (_label, silent, tty) => {
    mockVerify.mockReturnValue(missing);
    setTty(tty);

    const outcome = await ensurePackageManagerAvailable({ repoDir, silent, prompts });

    expect(mockChooseInstall).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ status: 'unavailable', packageManager: 'yarn' });
    const warnCalls = mockAppendToLogFile.mock.calls.filter(call => String(call[1]).startsWith('package-manager.missing'));
    expect(warnCalls).toEqual([['WARN', 'package-manager.missing pm=yarn source=packageManager-field', 'detect']]);
    expect(getPackageManagerChoice(repoDir)).toMatchObject({ status: 'unavailable', packageManager: 'yarn' });
  });

  it('asks once with the detected manager first and None last', async () => {
    mockVerify.mockReturnValue(missing);
    setTty(true);
    mockChooseInstall.mockResolvedValueOnce('none');

    await ensurePackageManagerAvailable({ repoDir, prompts });

    expect(mockChooseInstall).toHaveBeenCalledTimes(1);
    const [question] = mockChooseInstall.mock.calls[0];
    expect(question).toMatchObject({
      defaultValue: 'yarn',
      message: `No package manager found for ${path.basename(repoDir)} (yarn declared by packageManager-field). Install one?`,
    });
    expect(question.choices.map((choice: { value: string }) => choice.value)).toEqual(
      ['yarn', 'npm', 'pnpm', 'bun', 'deno', 'none'],
    );
    expect(question.choices[0].name).toContain('yarn (detected)');
    expect(question.choices.at(-1).name).toBe('None, continue without one');
  });

  it('marks the manager unavailable in conventions with a toolchain warning when None is chosen', async () => {
    mockVerify.mockReturnValue(missing);
    setTty(true);
    mockChooseInstall.mockResolvedValueOnce('none');

    await ensurePackageManagerAvailable({ repoDir, prompts });
    const conventions = detectRepoConventions(repoDir);

    expect(conventions.packageManagerUnavailable).toBe(true);
    expect(conventions.toolchainWarnings).toEqual([expect.stringContaining('no install was chosen')]);
  });

  it('turns None into a warning and a not-run dependency install result', async () => {
    mockVerify.mockReturnValue(missing);
    setTty(true);
    mockChooseInstall.mockResolvedValueOnce('none');

    await ensurePackageManagerAvailable({ repoDir, prompts });

    expectChoicePromptOnce('yarn', ['npm', 'pnpm', 'bun', 'deno']);
    expect(detectRepoConventions(repoDir).toolchainWarnings).toEqual([expect.stringContaining('no install was chosen')]);
    const verification = runDependencyInstallForVerification(repoDir, { timeoutMs: 1000, maxOutputBytes: 100 });
    expect(verification.result).toMatchObject({
      status: 'not-run', reason: 'yarn is not installed and no install was chosen',
    });
  });

  it('answers the prompt from WF_INSTALL_PACKAGE_MANAGER and installs without asking', async () => {
    withEnv({ WF_INSTALL_PACKAGE_MANAGER: 'yarn' });
    let installed = false;
    mockVerify.mockImplementation(() => (installed ? { ok: true, version: '1.22.22' } : missing));
    mockInstall.mockImplementation(async () => {
      installed = true;
      return { ok: true, commands: ['corepack enable'] };
    });

    const outcome = await ensurePackageManagerAvailable({ repoDir, silent: true, prompts });

    expect(mockChooseInstall).not.toHaveBeenCalled();
    expect(mockInstall).toHaveBeenCalledTimes(1);
    expect(mockInstall.mock.calls[0][0]).toMatchObject({ packageManager: 'yarn', version: '1.22.22' });
    expect(outcome).toEqual({ status: 'installed', packageManager: 'yarn', version: '1.22.22' });
    expect(detectRepoConventions(repoDir)).toMatchObject({ packageManager: 'yarn', packageManagerSource: 'user-installed' });
  });

  describe('install announcements', () => {
    const arrangeInstall = (): void => {
      withEnv({ WF_INSTALL_PACKAGE_MANAGER: 'yarn' });
      let installed = false;
      mockVerify.mockImplementation(() => (installed ? { ok: true, version: '1.22.22' } : missing));
      mockInstall.mockImplementation(async params => {
        params.onCommand?.('corepack enable');
        installed = true;
        return { ok: true, commands: ['corepack enable'] };
      });
    };

    it('announces install commands through the injected presenter instead of console.log', async () => {
      arrangeInstall();
      const mockPresenter = { progress: jest.fn() };

      await ensurePackageManagerAvailable({ repoDir, prompts, presenter: mockPresenter as unknown as CliPresenter });

      expect(mockPresenter.progress).toHaveBeenCalledWith('  Running: corepack enable');
      expect(console.log).not.toHaveBeenCalled();
    });

    it('announces nothing through the presenter when silent', async () => {
      arrangeInstall();
      const mockPresenter = { progress: jest.fn() };

      await ensurePackageManagerAvailable({
        repoDir, silent: true, prompts, presenter: mockPresenter as unknown as CliPresenter,
      });

      expect(mockPresenter.progress).not.toHaveBeenCalled();
    });
  });

  it('treats WF_INSTALL_PACKAGE_MANAGER=none as declining', async () => {
    withEnv({ WF_INSTALL_PACKAGE_MANAGER: 'none' });
    mockVerify.mockReturnValue(missing);

    expect(await ensurePackageManagerAvailable({ repoDir, prompts })).toMatchObject({ status: 'unavailable' });
    expect(mockInstall).not.toHaveBeenCalled();
  });

  it('rejects an unknown WF_INSTALL_PACKAGE_MANAGER value', async () => {
    withEnv({ WF_INSTALL_PACKAGE_MANAGER: 'pip' });
    mockVerify.mockReturnValue(missing);

    await expect(ensurePackageManagerAvailable({ repoDir, prompts })).rejects.toBeInstanceOf(ValidationError);
  });

  it('continues without a package manager when the installer fails', async () => {
    withEnv({ WF_INSTALL_PACKAGE_MANAGER: 'bun' });
    mockVerify.mockReturnValue(missing);
    mockInstall.mockResolvedValue({ ok: false, detail: 'exited with code 7', commands: ['sh -c curl'] });

    const outcome = await ensurePackageManagerAvailable({ repoDir, silent: true, prompts });

    expect(mockInstall).toHaveBeenCalledTimes(1);
    expect(mockInstall.mock.calls[0][0]).toMatchObject({ packageManager: 'bun' });
    expect(mockChooseInstall).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('bun install failed: exited with code 7') });
    expect(getPackageManagerChoice(repoDir)).toMatchObject({ status: 'unavailable' });
  });

  describe('pin confirm', () => {
    const installYarn = (): void => {
      let installed = false;
      mockVerify.mockImplementation(({ packageManager }) =>
        packageManager === 'yarn' && installed ? { ok: true, version: '1.22.22' } : missing);
      mockInstall.mockImplementation(async () => {
        installed = true;
        return { ok: true, commands: [] };
      });
      setTty(true);
    };

    it('appends packageManager as the last key, keeping tab indent and CRLF, after a yes', async () => {
      const file = writePackageJson('{\r\n\t"name": "app"\r\n}\r\n');
      installYarn();
      mockChooseInstall.mockResolvedValueOnce('yarn');
      mockConfirmPin.mockResolvedValueOnce(true);

      const outcome = await ensurePackageManagerAvailable({ repoDir, prompts });

      expect(outcome).toMatchObject({ status: 'installed', packageManager: 'yarn' });
      expectChoicePromptOnce('npm', ['yarn', 'pnpm', 'bun', 'deno']);
      expect(mockConfirmPin).toHaveBeenCalledTimes(1);
      expect(mockConfirmPin.mock.calls[0]).toEqual(['Add packageManager: yarn@1.22.22 to package.json?']);
      expect(fs.readFileSync(file, 'utf-8')).toBe('{\r\n\t"name": "app",\r\n\t"packageManager": "yarn@1.22.22"\r\n}\r\n');
    });

    it('offers the pin for pnpm when there is no lockfile and no field', async () => {
      writePackageJson('{\n  "name": "app"\n}\n');
      let installed = false;
      mockVerify.mockImplementation(({ packageManager }) =>
        packageManager === 'pnpm' && installed ? { ok: true, version: '9.1.0' } : missing);
      mockInstall.mockImplementation(async () => {
        installed = true;
        return { ok: true, commands: [] };
      });
      setTty(true);
      mockChooseInstall.mockResolvedValueOnce('pnpm');
      mockConfirmPin.mockResolvedValueOnce(false);

      await ensurePackageManagerAvailable({ repoDir, prompts });

      expect(mockConfirmPin).toHaveBeenCalledTimes(1);
      expect(mockConfirmPin.mock.calls[0]).toEqual(['Add packageManager: pnpm@9.1.0 to package.json?']);
    });

    it('is not offered when package.json already declares a packageManager', async () => {
      writePackageJson(JSON.stringify({ name: 'app', packageManager: 'yarn@1.22.22' }));
      installYarn();
      mockChooseInstall.mockResolvedValueOnce('yarn');

      await ensurePackageManagerAvailable({ repoDir, prompts });

      expect(mockChooseInstall).toHaveBeenCalledTimes(1);
      expect(mockConfirmPin).not.toHaveBeenCalled();
    });

    it('leaves package.json untouched after a no', async () => {
      const original = '{\n  "name": "app"\n}\n';
      const file = writePackageJson(original);
      installYarn();
      mockChooseInstall.mockResolvedValueOnce('yarn');
      mockConfirmPin.mockResolvedValueOnce(false);

      await ensurePackageManagerAvailable({ repoDir, prompts });

      expect(fs.readFileSync(file, 'utf-8')).toBe(original);
    });

    it('is not offered when the repo already has a lockfile', async () => {
      writePackageJson('{\n  "name": "app"\n}\n');
      fs.writeFileSync(path.join(repoDir, 'yarn.lock'), '');
      installYarn();
      mockChooseInstall.mockResolvedValueOnce('yarn');

      await ensurePackageManagerAvailable({ repoDir, prompts });

      expect(mockChooseInstall).toHaveBeenCalledTimes(1);
      expect(mockConfirmPin).not.toHaveBeenCalled();
    });

    it('is never offered for bun', async () => {
      writePackageJson('{\n  "name": "app"\n}\n');
      mockVerify.mockImplementation(({ packageManager }) =>
        packageManager === 'bun' && mockInstall.mock.calls.length > 0 ? { ok: true, version: '1.1.0' } : missing);
      mockInstall.mockResolvedValue({ ok: true, commands: [] });
      setTty(true);
      mockChooseInstall.mockResolvedValueOnce('bun');

      await ensurePackageManagerAvailable({ repoDir, prompts });

      expect(mockChooseInstall).toHaveBeenCalledTimes(1);
      expect(mockConfirmPin).not.toHaveBeenCalled();
    });
  });

  it('throws UserCancelledError and runs the disposer when Ctrl-C arrives during the prompt', async () => {
    mockVerify.mockReturnValue(missing);
    setTty(true);
    const mockDispose = jest.fn();
    let sigint: (() => void) | undefined;
    mockRegisterSigint.mockImplementation(handler => {
      sigint = handler;
      return mockDispose;
    });
    mockChooseInstall.mockImplementation(async () => {
      sigint?.();
      return 'yarn';
    });

    await expect(ensurePackageManagerAvailable({ repoDir, prompts })).rejects.toBeInstanceOf(UserCancelledError);

    expectChoicePromptOnce('yarn', ['npm', 'pnpm', 'bun', 'deno']);
    expect(mockDispose).toHaveBeenCalledTimes(1);
    expect(mockInstall).not.toHaveBeenCalled();
    expect(getPackageManagerChoice(repoDir)).toBeUndefined();
  });
});

describe('createPackageManagerPrompts', () => {
  const mockPromptService = createMockPromptService();
  const adapter = createPackageManagerPrompts(asPromptService(mockPromptService));

  afterEach(() => {
    jest.restoreAllMocks();
    mockPromptService.select.mockReset();
    mockPromptService.confirm.mockReset();
  });

  it('asks the install question through select and returns the chosen manager', async () => {
    mockPromptService.select.mockResolvedValueOnce('yarn');
    const choices = [{ name: 'yarn', value: 'yarn' }, { name: 'none', value: 'none' }];

    const result = await adapter.chooseInstall({ message: 'Install one?', choices, defaultValue: 'yarn' });

    expect(result).toBe('yarn');
    expect(mockPromptService.select).toHaveBeenCalledTimes(1);
    expect(mockPromptService.select.mock.calls[0][0]).toEqual({ message: 'Install one?', choices, default: 'yarn' });
  });

  it('asks the pin question through confirm with a false default', async () => {
    mockPromptService.confirm.mockResolvedValueOnce(true);

    const result = await adapter.confirmPin('Pin it?');

    expect(result).toBe(true);
    expect(mockPromptService.confirm).toHaveBeenCalledTimes(1);
    expect(mockPromptService.confirm.mock.calls[0][0]).toEqual({ message: 'Pin it?', default: false });
  });
});
