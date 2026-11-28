jest.mock('fs', () => ({
  existsSync: jest.fn(),
}));

jest.mock('node:os', () => {
  const actualOs = jest.requireActual('node:os');
  return { ...actualOs, homedir: jest.fn(() => '/home/tester') };
});

import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ConfigurationError } from '../common/errors/app.error';
import { restoreEnv, withEnv } from '../common/testing/env';
import { repoDirCandidates } from '../common/utils/repo-resolution';
import {
  findRepoFlag,
  findRepoFlagIndex,
  repoNotFoundMessage,
  resolveConfigCwd,
  resolveOrThrow,
} from './resolve-config-cwd';

describe('resolveConfigCwd', () => {
  let cwdSpy: jest.SpyInstance;
  let mockExistsSync: jest.MockedFunction<typeof fs.existsSync>;

  beforeEach(() => {
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue('/current/wf');
    mockExistsSync = fs.existsSync as jest.MockedFunction<typeof fs.existsSync>;
    mockExistsSync.mockReset();
    mockExistsSync.mockReturnValue(false);
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    jest.restoreAllMocks();
  });

  it('uses the first repo passed via -r when it resolves locally', () => {
    mockExistsSync.mockImplementation((candidate: fs.PathLike) => candidate === '/current/repo-a');

    expect(resolveConfigCwd(['issue', 'PROJ-3054', '--from', 'plan', '-r', 'repo-a'])).toBe(
      '/current/repo-a'
    );
  });

  it('uses the first repo passed via --repos when it resolves locally', () => {
    mockExistsSync.mockImplementation((candidate: fs.PathLike) => candidate === '/current/repo-a');

    expect(resolveConfigCwd(['issue', 'PROJ-3054', '--repos', 'repo-a', 'repo-b'])).toBe(
      '/current/repo-a'
    );
  });

  it('uses the inline --repos=value form', () => {
    mockExistsSync.mockImplementation((candidate: fs.PathLike) => candidate === '/current/repo-a');

    expect(resolveConfigCwd(['issue', 'PROJ-3054', '--repos=repo-a'])).toBe('/current/repo-a');
  });

  it('throws ConfigurationError when the repo override is not a local checkout', () => {
    expect(() => resolveConfigCwd(['issue:review', 'PROJ-123', '--repos=repo-c'])).toThrow(ConfigurationError);
  });

  it('includes searched paths in the error message when -r repo is unresolvable', () => {
    expect(() => resolveConfigCwd(['issue:review', 'PROJ-123', '-r', 'repo-c'])).toThrow(
      /Repository 'repo-c' not found/
    );
    expect(() => resolveConfigCwd(['issue:review', 'PROJ-123', '-r', 'repo-c'])).toThrow(
      /\/current\/wf\/repo-c/
    );
    expect(() => resolveConfigCwd(['issue:review', 'PROJ-123', '-r', 'repo-c'])).toThrow(
      /\/current\/repo-c/
    );
  });

  it('loads config from the first repo and leaves later unresolved repos to the command', () => {
    mockExistsSync.mockImplementation(target => target === path.resolve('/current/wf', 'repo-a'));

    expect(resolveConfigCwd(['issue:review', '-r', 'repo-a', 'repo-missing'])).toBe(
      path.resolve('/current/wf', 'repo-a')
    );
  });

  it('falls back to process.cwd when no repo override is present', () => {
    expect(resolveConfigCwd(['issue', 'PROJ-3054'])).toBe('/current/wf');
  });

  describe('exported helpers', () => {
    it('findRepoFlag returns the first repo token from -r, --repos and --repos=', () => {
      expect(findRepoFlag(['issue', '-r', 'a', 'b'])).toBe('a');
      expect(findRepoFlag(['issue', '--repos=c'])).toBe('c');
      expect(findRepoFlag(['issue'])).toBeNull();
    });

    it.each([
      [['issue', '-r', 'a'], 1],
      [['issue', '--repos=c'], 1],
      [['issue', '-r', '--other', '--repos', 'b'], 3],
      [['issue', '--repos='], -1],
      [['issue'], -1],
    ])('findRepoFlagIndex locates the flag carrying the first repo in %j', (argv, expected) => {
      expect(findRepoFlagIndex(argv)).toBe(expected);
    });

    it('resolveOrThrow returns the resolved directory or throws ConfigurationError', () => {
      mockExistsSync.mockImplementation((candidate: fs.PathLike) => candidate === '/current/repo-a');

      expect(resolveOrThrow('repo-a', '/current/wf')).toBe('/current/repo-a');
      expect(() => resolveOrThrow('missing', '/current/wf')).toThrow(ConfigurationError);
    });
  });

  describe('when the repo lives under a repos directory', () => {
    afterEach(() => {
      restoreEnv();
    });

    it('resolves from an unrelated cwd via WF_REPOS_DIR', () => {
      withEnv({ WF_REPOS_DIR: '/checkouts' });
      mockExistsSync.mockImplementation((candidate: fs.PathLike) => candidate === '/checkouts/repo-a');

      const resolved = resolveConfigCwd(['issue', 'PROJ-3054', '-r', 'repo-a']);

      expect(resolved).toBe('/checkouts/repo-a');
      expect(mockExistsSync.mock.calls.map(call => call[0])).toContain('/checkouts/repo-a');
    });

    it('resolves via a default base when WF_REPOS_DIR is unset', () => {
      withEnv({ WF_REPOS_DIR: undefined });
      const defaultPath = path.join(os.homedir(), 'Projects', 'repo-a');
      mockExistsSync.mockImplementation((candidate: fs.PathLike) => candidate === defaultPath);

      const resolved = resolveConfigCwd(['issue', 'PROJ-3054', '-r', 'repo-a']);

      expect(resolved).toBe(defaultPath);
      expect(mockExistsSync.mock.calls.map(call => call[0])).toContain(defaultPath);
    });

    it('lists every repos-base candidate and the WF_REPOS_DIR hint when nothing resolves', () => {
      withEnv({ WF_REPOS_DIR: undefined });
      const defaultCandidates = ['Apps', 'Projects', 'apps', 'projects'].map(name =>
        path.join(os.homedir(), name, 'repo-c')
      );

      let message = '';
      try {
        resolveConfigCwd(['issue:review', 'PROJ-123', '-r', 'repo-c']);
      } catch (error) {
        message = (error as Error).message;
      }

      for (const candidate of defaultCandidates) {
        expect(message).toContain(candidate);
      }
      expect(message).toContain(
        'Use an absolute path, run from a parent/sibling directory, '
        + 'or set WF_REPOS_DIR to the directory containing your repositories.'
      );
    });

    it('repoNotFoundMessage lists every candidate and the WF_REPOS_DIR hint', () => {
      withEnv({ WF_REPOS_DIR: '/checkouts' });

      const message = repoNotFoundMessage('repo-c', '/current/wf');

      expect(message.startsWith("Repository 'repo-c' not found. Searched:")).toBe(true);
      for (const candidate of repoDirCandidates('repo-c', '/current/wf')) {
        expect(message).toContain(`  - ${candidate}`);
      }
      expect(message).toContain('set WF_REPOS_DIR to the directory containing your repositories.');
    });

    it('does not probe default bases when WF_REPOS_DIR is set', () => {
      withEnv({ WF_REPOS_DIR: '/empty-checkouts' });

      expect(() => resolveConfigCwd(['issue', 'PROJ-3054', '-r', 'repo-a'])).toThrow(
        /\/empty-checkouts\/repo-a/
      );
      const probed = mockExistsSync.mock.calls.map(call => String(call[0]));
      expect(probed).toContain('/empty-checkouts/repo-a');
      expect(probed).not.toContain(path.join(os.homedir(), 'Projects', 'repo-a'));
    });
  });
});
