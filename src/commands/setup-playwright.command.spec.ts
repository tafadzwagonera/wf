import { Test } from '@nestjs/testing';
import { reinstallPlaywright } from '../review/ui-probe-playwright-install';
import { SetupPlaywrightCommand } from './setup-playwright.command';

jest.mock('../review/ui-probe-playwright-install');

const mockReinstallPlaywright = jest.mocked(reinstallPlaywright);

describe('SetupPlaywrightCommand', () => {
  let command: SetupPlaywrightCommand;
  let logSpy: jest.SpyInstance;

  const printedLines = (): string => logSpy.mock.calls.map(([line]) => String(line)).join('\n');

  beforeEach(async () => {
    jest.clearAllMocks();
    const module = await Test.createTestingModule({ providers: [SetupPlaywrightCommand] }).compile();
    command = module.get(SetupPlaywrightCommand);
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    process.exitCode = undefined;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('reinstalls once and reports the pinned version and root', async () => {
    mockReinstallPlaywright.mockResolvedValue({
      ok: true, playwrightRoot: '/home/u/.wf/playwright', reason: 'missing', version: '1.65.2',
    });

    await command.run();

    expect(mockReinstallPlaywright).toHaveBeenCalledTimes(1);
    expect(printedLines()).toContain('Playwright 1.65.2 is ready at /home/u/.wf/playwright');
  });

  it('prints the install line when the routine announces an install', async () => {
    mockReinstallPlaywright.mockImplementation(async ({ onInstalling } = {}) => {
      onInstalling?.('1.65.2');
      return { ok: true, playwrightRoot: '/r', reason: 'missing', version: '1.65.2' };
    });

    await command.run();

    expect(printedLines()).toContain('Installing Playwright 1.65.2 and Chromium');
  });

  it('prints a skip reason from the install module and exits 0', async () => {
    const skipReason = 'Playwright install skipped because WF_SKIP_PLAYWRIGHT_INSTALL=1';
    mockReinstallPlaywright.mockResolvedValue({ ok: false, reason: skipReason });

    await command.run();

    expect(mockReinstallPlaywright).toHaveBeenCalledTimes(1);
    expect(printedLines()).toContain(`Playwright was not installed: ${skipReason}`);
    expect(process.exitCode).toBeUndefined();
  });

  it('prints the failure reason and still exits 0', async () => {
    mockReinstallPlaywright.mockResolvedValue({ ok: false, reason: 'npm was not found on PATH' });

    await expect(command.run()).resolves.toBeUndefined();

    expect(mockReinstallPlaywright).toHaveBeenCalledTimes(1);
    expect(printedLines()).toContain('npm was not found on PATH');
    expect(process.exitCode).toBeUndefined();
  });
});
