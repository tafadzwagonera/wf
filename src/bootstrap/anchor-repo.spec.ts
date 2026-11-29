jest.mock('../common/utils/wf-paths', () => ({
  getWfReposDirs: jest.fn(),
}));
jest.mock('../common/logger/log-file-writer', () => ({
  appendToLogFile: jest.fn(),
}));
jest.mock('../common/utils/repo-resolution', () => ({
  resolveExistingRepoDir: jest.fn(),
  repoDirCandidates: jest.fn(),
}));

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { appendToLogFile } from '../common/logger/log-file-writer';
import { ConfigurationError } from '../common/errors/app.error';
import { repoDirCandidates, resolveExistingRepoDir } from '../common/utils/repo-resolution';
import { getWfReposDirs } from '../common/utils/wf-paths';
import { findCommandName, requiresAnchor, resolveAnchorArgv } from './anchor-repo';

const mockGetWfReposDirs = getWfReposDirs as jest.MockedFunction<typeof getWfReposDirs>;
const mockAppendToLogFile = appendToLogFile as jest.MockedFunction<typeof appendToLogFile>;
const mockResolveExistingRepoDir = resolveExistingRepoDir as jest.MockedFunction<typeof resolveExistingRepoDir>;
const mockRepoDirCandidates = repoDirCandidates as jest.MockedFunction<typeof repoDirCandidates>;

const insideCwd = '/repos/wf';
const nestedCwd = '/repos/wf/src';
const outsideCwd = '/tmp/elsewhere';

const createMockConfirm = (answer: boolean): jest.Mock<Promise<boolean>, [string]> =>
  jest.fn<Promise<boolean>, [string]>().mockResolvedValue(answer);

describe('anchor repo resolution', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    mockGetWfReposDirs.mockReturnValue(['/repos']);
    mockResolveExistingRepoDir.mockImplementation((token: string) => (token.startsWith('/') ? token : `/repos/${token}`));
    mockRepoDirCandidates.mockReturnValue(['/searched/path']);
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  describe('finding the command name', () => {
    it.each([
      [['issue:plan', 'ABC-1'], 'issue:plan'],
      [['--verbose', 'issue', 'ABC-1'], 'issue'],
      [[], undefined],
    ])('returns the first non-flag token of %j', (argv, expected) => {
      expect(findCommandName(argv)).toBe(expected);
    });
  });

  describe('deciding whether an anchor is required', () => {
    it.each([
      [['issue', 'ABC-1'], true],
      [['issue:implement', 'ABC-1'], true],
      [['issue:plan', 'ABC-1'], true],
      [['issue:review', 'ABC-1'], true],
      [['issue:generate', 'ABC-1'], true],
      [['issue:fetch', 'ABC-1'], true],
      [['issue:commit', 'ABC-1'], false],
    ])('returns the expected result for %j', (argv, expected) => {
      expect(requiresAnchor(argv)).toBe(expected);
    });
  });

  describe('when run from a direct child of a repos dir', () => {
    it('leaves argv unchanged without -r', async () => {
      const confirm = createMockConfirm(true);
      const argv = ['issue:plan', 'ABC-1'];

      const result = await resolveAnchorArgv({ argv, cwd: insideCwd, isInteractive: true, confirm });

      expect(result).toEqual(argv);
      expect(confirm).not.toHaveBeenCalled();
    });

    it('injects cwd as the first repo ahead of -r repos', async () => {
      const result = await resolveAnchorArgv({
        argv: ['issue:plan', '-r', 'other'], cwd: insideCwd, isInteractive: true, confirm: createMockConfirm(true),
      });

      expect(result).toEqual(['issue:plan', '-r', insideCwd, '-r', 'other']);
    });

    it('leaves argv unchanged when cwd is already the first -r token', async () => {
      const argv = ['issue:plan', '-r', insideCwd, 'other'];

      const confirm = createMockConfirm(true);

      const result = await resolveAnchorArgv({ argv, cwd: insideCwd, isInteractive: true, confirm });

      expect(result).toEqual(argv);
    });

    it('injects the inline --repos= form first', async () => {
      const result = await resolveAnchorArgv({
        argv: ['issue', '--repos=a'], cwd: insideCwd, isInteractive: true, confirm: createMockConfirm(true),
      });

      expect(result).toEqual(['issue', `--repos=${insideCwd}`, '--repos=a']);
    });

    it.each([
      [['issue:generate', '-r', 'other'], ['issue:generate', '-r', insideCwd, '-r', 'other']],
      [['issue:fetch', 'ABC-1', '-r', 'other'], ['issue:fetch', 'ABC-1', '-r', insideCwd, '-r', 'other']],
    ])('injects cwd as the first repo for %j', async (argv, expected) => {
      const confirm = createMockConfirm(true);

      const result = await resolveAnchorArgv({ argv, cwd: insideCwd, isInteractive: true, confirm });

      expect(result).toEqual(expected);
      expect(confirm).not.toHaveBeenCalled();
    });

    it.each([
      [['issue', '-r', 'a', 'b'], ['issue', '-r', insideCwd, '-r', 'a', 'b']],
      [['issue', '--repos', 'a', 'b'], ['issue', '-r', insideCwd, '--repos', 'a', 'b']],
    ])('injects cwd first for %j', async (argv, expected) => {
      const confirm = createMockConfirm(true);

      const result = await resolveAnchorArgv({ argv, cwd: insideCwd, isInteractive: true, confirm });

      expect(result).toEqual(expected);
    });
  });

  describe('when run from outside every repos dir', () => {
    it('keeps argv and logs nothing without -r', async () => {
      const confirm = createMockConfirm(true);
      const argv = ['issue', 'ABC-1'];

      const result = await resolveAnchorArgv({ argv, cwd: outsideCwd, isInteractive: true, confirm });

      expect(result).toEqual(argv);
      expect(confirm).not.toHaveBeenCalled();
      expect(mockAppendToLogFile).not.toHaveBeenCalled();
    });

    it('asks to confirm the first -r repo and continues on yes', async () => {
      const confirm = createMockConfirm(true);
      const argv = ['issue', '-r', 'api', 'web'];

      const result = await resolveAnchorArgv({ argv, cwd: outsideCwd, isInteractive: true, confirm });

      expect(result).toEqual(argv);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(confirm.mock.calls[0][0]).toBe('Is api the anchor repository?');
    });

    it.each(['issue:generate', 'issue:fetch'])('asks to confirm the first -r repo for %s', async command => {
      const confirm = createMockConfirm(true);
      const argv = [command, 'ABC-1', '-r', 'api'];

      const result = await resolveAnchorArgv({ argv, cwd: outsideCwd, isInteractive: true, confirm });

      expect(result).toEqual(argv);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(confirm.mock.calls[0][0]).toBe('Is api the anchor repository?');
    });

    it('throws ConfigurationError telling the user to put the anchor first on no', async () => {
      const confirm = createMockConfirm(false);

      const run = resolveAnchorArgv({ argv: ['issue', '-r', 'api'], cwd: outsideCwd, isInteractive: true, confirm });

      await expect(run).rejects.toThrow(ConfigurationError);
      await expect(run).rejects.toThrow(/anchor.*first.*-r/);
    });

    it('throws before asking when the first repo does not exist', async () => {
      mockResolveExistingRepoDir.mockReturnValue(null);
      const confirm = createMockConfirm(true);

      const run = resolveAnchorArgv({ argv: ['issue', '-r', 'missing'], cwd: outsideCwd, isInteractive: true, confirm });

      await expect(run).rejects.toThrow(/Repository 'missing' not found/);
      expect(confirm.mock.calls).toHaveLength(0);
    });

    it.each([
      ['non-interactive', ['issue', '-r', 'api'], false],
      ['-s', ['issue', '-r', 'api', '-s'], true],
      ['--silent', ['issue', '-r', 'api', '--silent'], true],
    ])('warns and logs instead of asking when %s', async (_label, argv, isInteractive) => {
      const confirm = createMockConfirm(true);

      const result = await resolveAnchorArgv({ argv, cwd: outsideCwd, isInteractive, confirm });

      expect(result).toEqual(argv);
      expect(confirm).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(mockAppendToLogFile).toHaveBeenCalledTimes(1);
      expect(mockAppendToLogFile).toHaveBeenCalledWith('WARN', warnSpy.mock.calls[0][0], 'anchor');
      expect(warnSpy.mock.calls[0][0]).toContain('api');
    });
  });

  describe('when issue:review is run from a direct child of a repos dir', () => {
    const prUrlOfWf = 'https://github.com/acme/wf/pull/7';
    const prUrlOfOther = 'https://github.com/acme/other/pull/7';

    it('injects cwd as the first -r for local changes', async () => {
      const result = await resolveAnchorArgv({
        argv: ['issue:review', '-r', 'other'], cwd: insideCwd, isInteractive: true, confirm: createMockConfirm(true),
      });

      expect(result).toEqual(['issue:review', '-r', insideCwd, '-r', 'other']);
    });

    it('is a no-op when the first -r is the current directory', async () => {
      const argv = ['issue:review', '-r', insideCwd, 'other'];

      const result = await resolveAnchorArgv({
        argv, cwd: insideCwd, isInteractive: true, confirm: createMockConfirm(true),
      });

      expect(result).toEqual(argv);
    });

    it('injects for a PR URL that belongs to the current repository', async () => {
      const result = await resolveAnchorArgv({
        argv: ['issue:review', prUrlOfWf, '-r', 'other'], cwd: insideCwd, isInteractive: true,
        confirm: createMockConfirm(true),
      });

      expect(result).toEqual(['issue:review', prUrlOfWf, '-r', insideCwd, '-r', 'other']);
    });

    it('leaves argv alone for a PR URL that belongs to another repository', async () => {
      const argv = ['issue:review', prUrlOfOther, '-r', 'other'];

      const result = await resolveAnchorArgv({
        argv, cwd: insideCwd, isInteractive: true, confirm: createMockConfirm(true),
      });

      expect(result).toEqual(argv);
    });

    it.each([
      ['a PR URL whose repository name differs only by case', 'https://github.com/acme/WF/pull/7'],
      ['a malformed URL token', 'http://'],
    ])('injects cwd for %s', async (_label, token) => {
      const result = await resolveAnchorArgv({
        argv: ['issue:review', token, '-r', 'other'], cwd: insideCwd, isInteractive: true,
        confirm: createMockConfirm(true),
      });

      expect(result).toEqual(['issue:review', token, '-r', insideCwd, '-r', 'other']);
    });
  });

  describe('when run from a nested directory', () => {
    it.each([
      ['issue without -r', ['issue', 'ABC-1']],
      ['issue:plan with extra flags', ['issue:plan', 'ABC-1', '-f', 'json']],
      ['issue:review without -r', ['issue:review', 'ABC-1']],
      ['a command that supports no multi-repo mode', ['issue:commit', '-k', 'ABC-1']],
    ])('throws and logs at ERROR level for %s', async (_label, argv) => {
      const confirm = createMockConfirm(true);

      const run = resolveAnchorArgv({ argv, cwd: nestedCwd, isInteractive: true, confirm });

      await expect(run).rejects.toThrow(ConfigurationError);
      await expect(run).rejects.toThrow('Run from the repo root /repos/wf or pass -r');
      expect(mockAppendToLogFile).toHaveBeenCalledWith('ERROR', 'Run from the repo root /repos/wf or pass -r', 'anchor');
      expect(confirm).not.toHaveBeenCalled();
    });

    it.each([
      ['issue -r', ['issue', '-r', 'api']],
      ['issue:review --repos', ['issue:review', 'ABC-1', '--repos', 'api']],
      ['issue:fetch --repos=', ['issue:fetch', '--repos=api']],
    ])('does not suggest passing -r when %s is already given', async (_label, argv) => {
      const run = resolveAnchorArgv({ argv, cwd: nestedCwd, isInteractive: true, confirm: createMockConfirm(true) });

      const expectedMessage = 'Run from the repo root /repos/wf; the anchor is the repo root, not a nested directory';
      await expect(run).rejects.toThrow(ConfigurationError);
      await expect(run).rejects.toThrow(expectedMessage);
      expect(mockAppendToLogFile).toHaveBeenCalledWith('ERROR', expectedMessage, 'anchor');
    });
  });

  describe('when the command is not an anchored command', () => {
    it.each([insideCwd, outsideCwd])('leaves argv unchanged from %s', async cwd => {
      const argv = ['issue:commit', 'ABC-1', '-r', 'api'];

      const result = await resolveAnchorArgv({ argv, cwd, isInteractive: true, confirm: createMockConfirm(true) });

      expect(result).toEqual(argv);
      expect(mockAppendToLogFile).not.toHaveBeenCalled();
    });
  });

  describe('when the repos dir is reached through a symlink', () => {
    let tempRoot: string;
    let linkedReposDir: string;

    beforeEach(() => {
      tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-repo-spec-')));
      fs.mkdirSync(path.join(tempRoot, 'real', 'wf', 'src'), { recursive: true });
      linkedReposDir = path.join(tempRoot, 'link');
      fs.symlinkSync(path.join(tempRoot, 'real'), linkedReposDir);
      mockGetWfReposDirs.mockReturnValue([linkedReposDir]);
    });

    afterEach(() => {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    it('treats a real-path direct child as inside and injects cwd', async () => {
      const cwd = path.join(tempRoot, 'real', 'wf');

      const result = await resolveAnchorArgv({
        argv: ['issue', '-r', 'other'], cwd, isInteractive: true, confirm: createMockConfirm(true),
      });

      expect(result).toEqual(['issue', '-r', cwd, '-r', 'other']);
    });

    it('rejects a real-path nested dir', async () => {
      const cwd = path.join(tempRoot, 'real', 'wf', 'src');

      const run = resolveAnchorArgv({ argv: ['issue'], cwd, isInteractive: true, confirm: createMockConfirm(true) });

      await expect(run).rejects.toThrow(ConfigurationError);
    });
  });
});
