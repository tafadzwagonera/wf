import { formatStageTag } from './stage-tag';

describe('formatStageTag', () => {
  it.each([
    ['claude-cli', '[claude-cli] '],
    [null, ''],
  ])('formats %p as %p', (label, expected) => {
    expect(formatStageTag(label)).toBe(expected);
  });
});
