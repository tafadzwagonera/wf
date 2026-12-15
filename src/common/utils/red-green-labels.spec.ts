import { RED_GREEN_LABEL_PATTERN, redGreenLabel } from './red-green-labels';

describe('red-green-labels', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['RED: Add src/a.spec.ts', 'RED'],
    ['  GREEN: Implement X', 'GREEN'],
    ['RED Add src/a.spec.ts', undefined],
    ['red: Add src/a.spec.ts', undefined],
    ['Update docs/x.md', undefined],
  ])('redGreenLabel(%j) returns %j', (text, expected) => {
    expect(redGreenLabel(text)).toBe(expected);
  });

  it('requires the colon in the pattern', () => {
    expect(RED_GREEN_LABEL_PATTERN.test('GREEN: x')).toBe(true);
    expect(RED_GREEN_LABEL_PATTERN.test('GREEN x')).toBe(false);
  });
});
