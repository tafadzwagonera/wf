import stringWidth from 'string-width';
import { restoreEnv, withEnv } from '../testing/env';
import { findLineNumber } from './edit-diff-lines';

type EditDiffModule = typeof import('./edit-diff-lines');

const loadPlain = (): EditDiffModule['formatEditDiffLines'] => {
  withEnv({ FORCE_COLOR: '0' });
  let loaded: EditDiffModule | undefined;
  jest.isolateModules(() => {
    loaded = require('./edit-diff-lines');
  });
  return (loaded as EditDiffModule).formatEditDiffLines;
};

describe('formatEditDiffLines', () => {
  let formatEditDiffLines: EditDiffModule['formatEditDiffLines'];

  beforeEach(() => {
    formatEditDiffLines = loadPlain();
  });

  afterEach(() => {
    restoreEnv();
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

describe('formatEditDiffLines context rows', () => {
  let formatEditDiffLines: EditDiffModule['formatEditDiffLines'];

  beforeEach(() => {
    formatEditDiffLines = loadPlain();
  });

  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
  });

  const fileText = Array.from({ length: 20 }, (_, index) => `line${index + 1}`).join('\n');
  const replaceLine = (lineNumber: number, count = 1) => {
    const lines = fileText.split('\n');
    const oldText = lines.slice(lineNumber - 1, lineNumber - 1 + count).join('\n');
    return { oldText, startLine: lineNumber, fileText };
  };

  it('shows three unchanged rows on each side of a one-line edit', () => {
    const lines = formatEditDiffLines({ ...replaceLine(10), newText: 'NEW', maxLines: 20 });

    expect(lines).toEqual([
      ' 7   line7',
      ' 8   line8',
      ' 9   line9',
      '10 - line10',
      '10 + NEW',
      '11   line11',
      '12   line12',
      '13   line13',
    ]);
  });

  it('numbers removed rows from the old file and added and trailing rows from the new file', () => {
    const lines = formatEditDiffLines({ ...replaceLine(10, 2), newText: 'A\nB\nC', maxLines: 20 });

    expect(lines.slice(3)).toEqual([
      '10 - line10',
      '11 - line11',
      '10 + A',
      '11 + B',
      '12 + C',
      '13   line12',
      '14   line13',
      '15   line14',
    ]);
  });

  it('shows fewer leading rows near the start of the file', () => {
    const lines = formatEditDiffLines({ ...replaceLine(2), newText: 'NEW', maxLines: 20 });

    expect(lines.slice(0, 2)).toEqual(['1   line1', '2 - line2']);
  });

  it('shows fewer trailing rows near the end of the file', () => {
    const lines = formatEditDiffLines({ ...replaceLine(19), newText: 'NEW', maxLines: 20 });

    expect(lines.slice(-3)).toEqual(['19 - line19', '19 + NEW', '20   line20']);
  });

  it('shows no context rows without file text', () => {
    const lines = formatEditDiffLines({ oldText: 'a\nb\nc', newText: 'a\nB\nc', maxLines: 20, startLine: 10 });

    expect(lines).toEqual(['11 - b', '11 + B']);
  });

  it('counts only changed lines against the cap', () => {
    const newText = Array.from({ length: 25 }, (_, index) => `n${index}`).join('\n');
    const lines = formatEditDiffLines({ oldText: '', newText, maxLines: 20, startLine: 10, fileText });

    const expectedAdded = Array.from({ length: 20 }, (_, index) => `${String(10 + index).padStart(2)} + n${index}`);
    expect(lines).toEqual([' 7   line7', ' 8   line8', ' 9   line9', ...expectedAdded, '… 5 more lines']);
  });

  it('shows no context rows when file text is given without a start line', () => {
    expect(formatEditDiffLines({ oldText: 'b', newText: 'B', maxLines: 20, fileText })).toEqual(['- b', '+ B']);
  });

  it('shows only the leading context rows when no changed rows fit the cap', () => {
    const lines = formatEditDiffLines({ ...replaceLine(10), newText: 'LINE10', maxLines: 0 });
    expect(lines).toEqual(['7   line7', '8   line8', '9   line9', '… 2 more lines']);
  });

  it('expands tabs to four spaces', () => {
    expect(formatEditDiffLines({ oldText: '', newText: '\tx', maxLines: 20 })).toEqual(['+     x']);
  });
});

describe('formatEditDiffLines colour', () => {
  const stripAnsi = (text: string): string => text.replaceAll(new RegExp(String.raw`\u001B\[[0-9;]*m`, 'g'), '');

  const loadColoured = (overrides: Record<string, string | undefined> = {}): typeof import('./edit-diff-lines') => {
    withEnv({ FORCE_COLOR: '1', ...overrides });
    let loaded: typeof import('./edit-diff-lines') | undefined;
    jest.isolateModules(() => {
      loaded = require('./edit-diff-lines');
    });
    return loaded as typeof import('./edit-diff-lines');
  };

  const addedRow = (overrides: Record<string, string | undefined>): string =>
    loadColoured(overrides).formatEditDiffLines({ oldText: '', newText: 'x', maxLines: 20 })[0];

  const backgroundCode = (row: string): string =>
    new RegExp(String.raw`\u001B\[48;[0-9;]*m`).exec(row)?.[0] ?? '';

  const originalColumns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');

  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
    if (originalColumns) Object.defineProperty(process.stdout, 'columns', originalColumns);
    else delete (process.stdout as { columns?: number }).columns;
  });

  it.each(['truecolor', '24bit'])('gives added rows a truecolor background when COLORTERM is %s', colorterm => {
    expect(addedRow({ COLORTERM: colorterm })).toContain('\u001B[48;2;');
  });

  it.each(['xterm-256color', 'screen-256color'])('gives added rows a 256-colour background when TERM is %s', term => {
    expect(addedRow({ COLORTERM: undefined, TERM: term })).toContain('\u001B[48;5;');
  });

  it('uses basic backgrounds when no richer colour support is advertised', () => {
    const env = { COLORTERM: undefined, TERM: 'xterm' };
    const { formatEditDiffLines: format } = loadColoured(env);

    expect(format({ oldText: '', newText: 'x', maxLines: 20 })[0]).toContain('\u001B[42m');
    expect(format({ oldText: 'x', newText: '', maxLines: 20 })[0]).toContain('\u001B[41m');
  });

  it('gives removed rows a red truecolor background', () => {
    const { formatEditDiffLines: format } = loadColoured({ COLORTERM: 'truecolor' });

    expect(format({ oldText: 'x', newText: '', maxLines: 20 })[0]).toContain('\u001B[48;2;');
  });

  it.each([
    ['FORCE_COLOR is 0', { FORCE_COLOR: '0', COLORTERM: 'truecolor' }],
    ['NO_COLOR is set', { NO_COLOR: '1', FORCE_COLOR: undefined, COLORTERM: 'truecolor' }],
  ])('emits no escape codes when %s', (_name, env) => {
    withEnv(env);
    let plain: typeof import('./edit-diff-lines') | undefined;
    jest.isolateModules(() => {
      plain = require('./edit-diff-lines');
    });

    expect(plain?.formatEditDiffLines({ oldText: '', newText: 'x', maxLines: 20 })).toEqual(['+ x']);
  });

  it('picks different backgrounds for the light and dark themes', () => {
    const light = backgroundCode(addedRow({ COLORTERM: 'truecolor', WF_DIFF_THEME: 'light' }));
    const dark = backgroundCode(addedRow({ COLORTERM: 'truecolor', WF_DIFF_THEME: 'dark' }));

    expect(light.startsWith('\u001B[48;2;')).toBe(true);
    expect(dark.startsWith('\u001B[48;2;')).toBe(true);
    expect(light).not.toEqual(dark);
  });

  it('reads the light theme from COLORFGBG when WF_DIFF_THEME is unset', () => {
    const fromColorfgbg = addedRow({ COLORTERM: 'truecolor', WF_DIFF_THEME: undefined, COLORFGBG: '0;15' });
    const light = addedRow({ COLORTERM: 'truecolor', WF_DIFF_THEME: 'light' });

    expect(fromColorfgbg).toEqual(light);
  });

  it.each([
    ['COLORFGBG reports a dark background', { COLORFGBG: '15;0' }],
    ['COLORFGBG is malformed', { COLORFGBG: 'abc' }],
  ])('uses the dark theme when %s', (_name, env) => {
    const resolved = addedRow({ COLORTERM: 'truecolor', WF_DIFF_THEME: undefined, ...env });
    const dark = addedRow({ COLORTERM: 'truecolor', WF_DIFF_THEME: 'dark' });

    expect(resolved).toEqual(dark);
  });

  it('ignores an unrecognised WF_DIFF_THEME and falls back to COLORFGBG', () => {
    const resolved = addedRow({ COLORTERM: 'truecolor', WF_DIFF_THEME: 'Light', COLORFGBG: '0;15' });
    const light = addedRow({ COLORTERM: 'truecolor', WF_DIFF_THEME: 'light' });

    expect(resolved).toEqual(light);
  });

  it('highlights the new rows independently of the removed code', () => {
    const { formatEditDiffLines: format } = loadColoured({ COLORTERM: 'truecolor' });
    const base = { filePath: 'a.ts', startLine: 2, fileText: 'a\nOLD\nc', newText: 'const x = 1;', maxLines: 20 };
    const newRow = (oldText: string): string =>
      format({ ...base, oldText }).find(row => stripAnsi(row).includes('+ const x = 1;')) ?? '';

    const afterOpenComment = newRow('/* open');
    const afterPlainCode = newRow('let y = 2;');

    expect(afterOpenComment).toBe(afterPlainCode);
    expect(afterOpenComment).toContain('\u001B[34m');
  });

  it('pads rows with wide characters to the terminal width in display cells', () => {
    Object.defineProperty(process.stdout, 'columns', { value: 40, configurable: true });
    const { formatEditDiffLines: format } = loadColoured({ COLORTERM: 'truecolor' });

    const [row] = format({ oldText: '', newText: "const s = '日本';", maxLines: 20 });

    expect(stringWidth(stripAnsi(row))).toBe(40);
  });

  it('defaults to the dark theme when nothing is set', () => {
    const unset = addedRow({ COLORTERM: 'truecolor', WF_DIFF_THEME: undefined, COLORFGBG: undefined });
    const dark = addedRow({ COLORTERM: 'truecolor', WF_DIFF_THEME: 'dark' });

    expect(unset).toEqual(dark);
  });

  it('highlights the leading context rows when no changed rows fit the cap', () => {
    const { formatEditDiffLines: format } = loadColoured({ COLORTERM: 'truecolor' });
    const lines = format({
      filePath: 'a.ts',
      fileText: 'const a = 1;\nconst b = 2;\nconst c = 3;',
      startLine: 3,
      oldText: 'const c = 3;',
      newText: 'const c = 4;',
      maxLines: 0,
    });

    expect(lines[0]).toContain('\u001B[');
    expect(lines[0]).not.toContain('\u001B[48;');
    expect(lines[1]).toContain('\u001B[');
    expect(lines[1]).not.toContain('\u001B[48;');
    expect(stripAnsi(lines[0])).toBe('1   const a = 1;');
    expect(stripAnsi(lines[1])).toBe('2   const b = 2;');
    expect(stripAnsi(lines[2])).toBe('… 2 more lines');
  });

  it('expands tabs before padding so the row still fills the terminal width', () => {
    Object.defineProperty(process.stdout, 'columns', { value: 40, configurable: true });
    const { formatEditDiffLines: format } = loadColoured({ COLORTERM: 'truecolor' });

    const [row] = format({ oldText: '', newText: '\tx', maxLines: 20 });

    expect(stripAnsi(row)).toBe(`+     x${' '.repeat(40 - '+     x'.length)}`);
  });

  it('pads changed rows to the terminal width but leaves context rows alone', () => {
    Object.defineProperty(process.stdout, 'columns', { value: 40, configurable: true });
    const { formatEditDiffLines: format } = loadColoured({ COLORTERM: 'truecolor' });

    const lines = format({ oldText: 'b', newText: 'B', maxLines: 20, startLine: 2, fileText: 'a\nb\nc' });

    expect(lines.map(line => stripAnsi(line).length)).toEqual(['1   a'.length, 40, 40, '3   c'.length]);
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
