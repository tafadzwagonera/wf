import { restoreEnv, withEnv } from '../testing/env';

const ESC = '\u001B';
const ansiPattern = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');
const stripAnsi = (text: string): string => text.replaceAll(ansiPattern, '');

type HighlightModule = typeof import('./syntax-highlight');

type LoadedHighlighter = HighlightModule & {
  cliHighlight: typeof import('cli-highlight');
  logFileWriter: typeof import('../logger/log-file-writer');
};

const loadHighlighter = (overrides: Record<string, string | undefined>): LoadedHighlighter => {
  withEnv(overrides);
  let loaded: LoadedHighlighter | undefined;
  jest.isolateModules(() => {
    loaded = {
      ...require('./syntax-highlight'),
      cliHighlight: require('cli-highlight'),
      logFileWriter: require('../logger/log-file-writer'),
    };
  });
  return loaded as LoadedHighlighter;
};

describe('highlightLines', () => {
  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
  });

  describe('when colour is enabled', () => {
    it('colours a known language without changing the text', () => {
      const { highlightLines } = loadHighlighter({ FORCE_COLOR: '1' });

      const result = highlightLines(['const a = 1;'], 'a.ts');

      expect(result).toHaveLength(1);
      expect(result[0]).toContain(ESC + '[');
      expect(stripAnsi(result[0])).toBe('const a = 1;');
    });

    it('paints non-keyword text in the muted gray used for write-target lines', () => {
      const { highlightLines } = loadHighlighter({ FORCE_COLOR: '1' });

      const [line] = highlightLines(['const total = count;'], 'a.ts');

      expect(line).toMatch(new RegExp(`${ESC}\\[90m[^${ESC}]*total`));
      expect(line).toMatch(new RegExp(`${ESC}\\[90m[^${ESC}]*count`));
    });

    it('returns the input unchanged for an unknown extension', () => {
      const { highlightLines } = loadHighlighter({ FORCE_COLOR: '1' });

      expect(highlightLines(['const a = 1;'], 'notes.unknownext')).toEqual(['const a = 1;']);
    });

    it('returns one line per input line for a multi-line block comment', () => {
      const { highlightLines } = loadHighlighter({ FORCE_COLOR: '1' });

      expect(highlightLines(['/* one', ' two', ' three */'], 'a.ts')).toHaveLength(3);
    });

    it('falls back to the plain lines and logs a warning when the highlighter throws', () => {
      const { highlightLines, cliHighlight, logFileWriter } = loadHighlighter({ FORCE_COLOR: '1' });
      const highlightSpy = jest.spyOn(cliHighlight, 'highlight').mockImplementation(() => {
        throw new Error('boom');
      });
      const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const lines = ['const a = 1;', 'const b = 2;'];

      const result = highlightLines(lines, 'a.ts');

      expect(result).toEqual(lines);
      expect(highlightSpy).toHaveBeenCalledTimes(1);
      expect(highlightSpy.mock.calls[0][0]).toBe(lines.join('\n'));
      expect(highlightSpy.mock.calls[0][1]).toMatchObject({ language: 'ts', ignoreIllegals: true });
      expect(highlightSpy.mock.calls[0][1]?.theme).toBeDefined();
      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(logSpy.mock.calls[0][0]).toBe('WARN');
      expect(logSpy.mock.calls[0][1]).toContain('boom');
    });
  });

  describe('when consola enables colour but chalk would not', () => {
    it('still colours tokens with the consola palette', () => {
      const isattySpy = jest.spyOn(require('node:tty'), 'isatty').mockReturnValue(false);
      const { highlightLines } = loadHighlighter({
        FORCE_COLOR: undefined,
        NO_COLOR: undefined,
        CI: '1',
        GITHUB_ACTIONS: 'true',
      });

      const result = highlightLines(['const a = 1;'], 'a.ts');

      expect(result[0]).toContain(`${ESC}[34m`);
      expect(stripAnsi(result[0])).toBe('const a = 1;');
      expect(isattySpy.mock.calls.some(([fd]) => fd === 1)).toBe(true);
    });
  });

  describe('when colour is disabled', () => {
    it('returns the plain lines', () => {
      const { highlightLines } = loadHighlighter({ FORCE_COLOR: '0' });

      expect(highlightLines(['const a = 1;'], 'a.ts')).toEqual(['const a = 1;']);
    });
  });
});
