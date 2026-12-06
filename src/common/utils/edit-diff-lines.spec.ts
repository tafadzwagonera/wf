import chalk from 'chalk';
import { findLineNumber, formatEditDiffLines } from './edit-diff-lines';

describe('formatEditDiffLines', () => {
  const originalChalkLevel = chalk.level;

  beforeAll(() => {
    chalk.level = 0;
  });

  afterAll(() => {
    chalk.level = originalChalkLevel;
  });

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
  const originalChalkLevel = chalk.level;

  beforeAll(() => {
    chalk.level = 3;
  });

  afterAll(() => {
    chalk.level = originalChalkLevel;
  });

  it('paints added lines in a dimmed dark green', () => {
    expect(formatEditDiffLines({ oldText: '', newText: 'x', maxLines: 20 })).toEqual([
      chalk.hex('#2e7d32').dim('+ x'),
    ]);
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
