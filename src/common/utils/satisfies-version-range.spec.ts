import { isParseableRange, satisfiesVersionRange } from './satisfies-version-range';

describe('isParseableRange', () => {
  it.each(['18', '>=18 <23', '^22', '10.x', '22.1.0 || 24', 'iron || 22'])('accepts %s', range => {
    expect(isParseableRange(range)).toBe(true);
  });

  it.each(['iron', 'hydrogen', 'lts/*', ''])('rejects %j', range => {
    expect(isParseableRange(range)).toBe(false);
  });
});

describe('satisfiesVersionRange', () => {
  it.each([
    ['v22.23.4', '>=18', true],
    ['v22.23.4', '>=18 <22', false],
    ['v22.23.4', '22.x', true],
    ['v22.23.4', '24.15.0', false],
    ['v24.15.0', '24.15.0', true],
    ['v22.23.4', '^22.1.0', true],
    ['v23.0.0', '^22.1.0', false],
    ['v22.23.4', '~22.23', true],
    ['v22.24.0', '~22.23', false],
    ['v22.23.4', '20 || 22', true],
    ['v22.23.4', '>= 18', true],
    ['v22.23.4', '*', true],
    ['v22.23.4', 'lts/*', false],
    ['22.0.0-rc.1', '>=22.0.0', false],
    ['22.0.0-rc.1', '>=22.0.0-rc.2', false],
    ['23.0.0-rc.1', '>=22.0.0-rc.1', false],
    ['22.0.0-rc.5', '>=22.0.0-rc.1', true],
    ['22.0.0-rc', '>=22.0.0-1', true],
    ['22.0.0-1', '>=22.0.0-rc', false],
    ['22.0.0-rc.3', '>=22.0.0-rc.2', true],
    ['22.0.0-rc.10', '>=22.0.0-rc.2', true],
    ['v20.5.0', '18.0.0 - 22.0.0', true],
    ['v23.0.0', '18.0.0 - 22.0.0', false],
    ['v17.9.0', '18.0.0 - 22.0.0', false],
    ['v0.0.5', '^0.0', true],
    ['v0.1.0', '^0.0', false],
    ['v1.2.0', '^0', false],
  ])('%s against "%s" is %s', (version, range, expected) => {
    expect(satisfiesVersionRange(version, range)).toBe(expected);
  });
});
