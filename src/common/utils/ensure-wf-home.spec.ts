import * as fs from 'node:fs';
import { ensureWfHome } from './ensure-wf-home';
import { getWfHomeDir } from './wf-paths';
import { asPromptService, createMockPromptService } from '../testing/prompt-service';

jest.mock('fs');

const mockExistsSync = fs.existsSync as jest.MockedFunction<typeof fs.existsSync>;
const mockMkdirSync = fs.mkdirSync as jest.MockedFunction<typeof fs.mkdirSync>;
const mockPromptService = createMockPromptService();
const promptService = asPromptService(mockPromptService);

describe('ensureWfHome', () => {
  const originalIsTTY = process.stdin.isTTY;

  afterEach(() => {
    jest.resetAllMocks();
    jest.restoreAllMocks();
    Object.defineProperty(process.stdin, 'isTTY', {
      value: originalIsTTY,
      writable: true,
      configurable: true,
    });
  });

  it('returns immediately when ~/.wf exists', async () => {
    mockExistsSync.mockReturnValue(true);

    await ensureWfHome(promptService);

    expect(mockExistsSync).toHaveBeenCalledWith(getWfHomeDir());
    expect(mockMkdirSync).not.toHaveBeenCalled();
  });

  it('prompts and creates directories when TTY available and user confirms', async () => {
    mockExistsSync.mockReturnValue(false);
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      writable: true,
      configurable: true,
    });
    mockPromptService.confirm.mockResolvedValue(true);

    await ensureWfHome(promptService);

    expect(mockPromptService.confirm).toHaveBeenCalledTimes(1);
    expect(mockPromptService.confirm.mock.calls[0][0]).toMatchObject({ message: 'Create it now?', default: true });
    expect(mockMkdirSync).toHaveBeenCalledTimes(3);
  });

  it('throws when user declines', async () => {
    mockExistsSync.mockReturnValue(false);
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      writable: true,
      configurable: true,
    });
    mockPromptService.confirm.mockResolvedValue(false);

    await expect(ensureWfHome(promptService)).rejects.toThrow(/wf home directory.*is required/);

    expect(mockPromptService.confirm).toHaveBeenCalledTimes(1);
    expect(mockPromptService.confirm.mock.calls[0][0]).toEqual({ message: 'Create it now?', default: true });
  });

  it('throws when no TTY available', async () => {
    mockExistsSync.mockReturnValue(false);
    Object.defineProperty(process.stdin, 'isTTY', {
      value: false,
      writable: true,
      configurable: true,
    });

    await expect(ensureWfHome(promptService)).rejects.toThrow(/does not exist.*Create it manually/);

    expect(mockPromptService.confirm).not.toHaveBeenCalled();
  });
});
