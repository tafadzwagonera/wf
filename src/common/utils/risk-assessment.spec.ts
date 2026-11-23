import { assessRiskTier } from './risk-assessment';

describe('assessRiskTier', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['high', 1, 'high'],
    ['medium', 1, 'medium'],
    ['low', 1, 'low'],
    ['high', 0.5, 'medium'],
    ['high', 0.67, 'high'],
    ['high', 0.66, 'medium'],
    ['medium', 0.5, 'low'],
    ['medium', 0.51, 'medium'],
    ['low', 0, 'low'],
  ] as const)('maps %s impact with risk %s to %s', (impact, risk, expected) => {
    expect(assessRiskTier({ impact, risk })).toBe(expected);
  });

  it.each([
    ['high', 'high'],
    ['medium', 'medium'],
    ['low', 'low'],
  ] as const)('treats missing risk as certain for %s impact', (impact, expected) => {
    expect(assessRiskTier({ impact })).toBe(expected);
  });

  it.each(['high', 'medium', 'low'] as const)('never raises the tier of %s impact when risk is below 1', impact => {
    const order = ['low', 'medium', 'high'];
    const certain = order.indexOf(assessRiskTier({ impact }));
    for (const risk of [0, 0.25, 0.5, 0.75, 0.99]) {
      expect(order.indexOf(assessRiskTier({ impact, risk }))).toBeLessThanOrEqual(certain);
    }
  });
});
