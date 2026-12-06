import { restoreEnv, withEnv } from '../testing/env';
import { findLineNumber, formatEditDiffLines } from './edit-diff-lines';

describe('formatEditDiffLines', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('shows one removed and one added line for a replaced middle line', () => {
    expect(formatEditDiffLines({ oldText: 'a\nb\nc', newText: 'a\nB\nc', maxLines: 20 })).toEqual(['- b', '+ B']);
  });

  it('shows only added lines when the old text is empty', () => {
    expect(formatEditDiffLines({ oldText: '', newText: 'x\ny', maxLines: 20 })).toEqual(['+ x', '+ y']);
  });

  it('shows only removed lines when the new text is empty', () => {
    expect(formatEditDiffLines({ oldText: 'x\ny', newText: '', maxLines: 20 })).toEqual(['- x', '- y']);
  });

  it('returns nothing for identical text', () => {
    expect(formatEditDiffLines({ oldText: 'a\nb', newText: 'a\nb', maxLines: 20 })).toEqual([]);
  });

  it('adds no blank line for a trailing newline', () => {
    expect(formatEditDiffLines({ oldText: '', newText: 'x\n', maxLines: 20 })).toEqual(['+ x']);
  });

  it('leaves no carriage returns in CRLF output', () => {
    expect(formatEditDiffLines({ oldText: 'a\r\nb', newText: 'a\r\nc', maxLines: 20 })).toEqual(['- b', '+ c']);
  });

  it('caps the output and reports how many lines were hidden', () => {
    const newText = Array.from({ length: 25 }, (_, index) => `line${index}`).join('\n');
    const lines = formatEditDiffLines({ oldText: '', newText, maxLines: 20 });
    expect(lines).toHaveLength(21);
    expect(lines.at(-1)).toBe('… 5 more lines');
  });

  it.each([
    ['old', 'a\0b', 'c'],
    ['new', 'c', 'a\0b'],
  ])('returns nothing when the %s text is binary', (_side, oldText, newText) => {
    expect(formatEditDiffLines({ oldText, newText, maxLines: 20 })).toEqual([]);
  });

  it('numbers changed lines from the line where the edit starts', () => {
    const lines = formatEditDiffLines({ oldText: 'a\nb\nc', newText: 'a\nB\nc', maxLines: 20, startLine: 10 });
    expect(lines).toEqual(['11 - b', '11 + B']);
  });

  it('right-aligns line numbers to the widest number shown', () => {
    const lines = formatEditDiffLines({ oldText: '', newText: 'x\ny', maxLines: 20, startLine: 9 });
    expect(lines).toEqual([' 9 + x', '10 + y']);
  });

  it('numbers lines after the trimmed common prefix of a multi-line edit', () => {
    const lines = formatEditDiffLines({ oldText: 'a\nb\nc\nd', newText: 'a\nb\nX\nd', maxLines: 20, startLine: 4 });
    expect(lines).toEqual(['6 - c', '6 + X']);
  });

  it('still shows a change in the last line of a long text', () => {
    const body = Array.from({ length: 50 }, (_, index) => `line${index}`);
    const oldText = [...body, 'end'].join('\n');
    const newText = [...body, 'END'].join('\n');
    expect(formatEditDiffLines({ oldText, newText, maxLines: 20 })).toEqual(['- end', '+ END']);
  });
});

describe('formatEditDiffLines colour', () => {
  const loadColoured = (overrides: Record<string, string | undefined> = {}): typeof import('./edit-diff-lines') => {
    withEnv({ FORCE_COLOR: '1', ...overrides });
    let loaded: typeof import('./edit-diff-lines') | undefined;
    jest.isolateModules(() => {
      loaded = require('./edit-diff-lines');
    });
    return loaded as typeof import('./edit-diff-lines');
  };

  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
  });

  it.each(['truecolor', '24bit'])('paints added lines in a dimmed dark green when COLORTERM is %s', colorterm => {
    const { formatEditDiffLines: formatColoured } = loadColoured({ COLORTERM: colorterm });

    expect(formatColoured({ oldText: '', newText: 'x', maxLines: 20 })).toEqual([
      '\u001b[38;2;46;125;50m\u001b[2m+ x\u001b[22m\u001b[39m',
    ]);
  });

  it.each(['xterm-256color', 'screen-256color', 'tmux-256color'])(
    'paints added lines in the 256-colour dark green when TERM is %s and truecolor is not advertised',
    term => {
      const { formatEditDiffLines: formatColoured } = loadColoured({ COLORTERM: undefined, TERM: term });

      expect(formatColoured({ oldText: '', newText: 'x', maxLines: 20 })).toEqual([
        '\u001b[38;5;28m\u001b[2m+ x\u001b[22m\u001b[39m',
      ]);
    },
  );

  it.each([undefined, 'xterm'])('falls back to basic green for added lines when TERM is %s', term => {
    const { formatEditDiffLines: formatColoured } = loadColoured({ COLORTERM: undefined, TERM: term });

    expect(formatColoured({ oldText: '', newText: 'x', maxLines: 20 })).toEqual([
      '\u001b[32m\u001b[2m+ x\u001b[22m\u001b[39m',
    ]);
  });

  it.each(['truecolor', undefined])('paints removed lines in a dimmed red when COLORTERM is %s', colorterm => {
    const { formatEditDiffLines: formatColoured } = loadColoured({ COLORTERM: colorterm });

    expect(formatColoured({ oldText: 'x', newText: '', maxLines: 20 })).toEqual([
      '\u001b[31m\u001b[2m- x\u001b[22m\u001b[39m',
    ]);
  });

  it('leaves lines unstyled when colour is switched off', () => {
    withEnv({ FORCE_COLOR: '0' });
    let plain: typeof import('./edit-diff-lines') | undefined;
    jest.isolateModules(() => {
      plain = require('./edit-diff-lines');
    });

    expect(plain?.formatEditDiffLines({ oldText: '', newText: 'x', maxLines: 20 })).toEqual(['+ x']);
  });

  it.each([
    ['FORCE_COLOR is 0', { FORCE_COLOR: '0', COLORTERM: 'truecolor' }],
    ['NO_COLOR is set', { NO_COLOR: '1', FORCE_COLOR: undefined, COLORTERM: 'truecolor' }],
  ])('emits plain text under truecolor when %s', (_name, env) => {
    withEnv(env);
    let plain: typeof import('./edit-diff-lines') | undefined;
    jest.isolateModules(() => {
      plain = require('./edit-diff-lines');
    });

    expect(plain?.formatEditDiffLines({ oldText: '', newText: 'x', maxLines: 20 })).toEqual(['+ x']);
  });
});

describe('findLineNumber', () => {
  it.each([
    ['first line', 'alpha\nbeta', 'alpha', 1],
    ['later line', 'one\ntwo\nthree', 'three', 3],
    ['mid-line match', 'one\nfoo bar', 'bar', 2],
    ['CRLF content', 'one\r\ntwo', 'two', 2],
  ])('returns the 1-based line of the %s', (_label, content, snippet, expected) => {
    expect(findLineNumber(content, snippet)).toBe(expected);
  });

  it.each([
    ['the snippet is absent', 'one\ntwo', 'three'],
    ['the snippet is empty', 'one\ntwo', ''],
  ])('returns undefined when %s', (_label, content, snippet) => {
    expect(findLineNumber(content, snippet)).toBeUndefined();
  });
});
