import { packageManagerSchema, planCorrelationMatchSchema, repoConventionsContextSchema } from './detection.schema';

const createMockCorrelationMatch = (overrides: Record<string, unknown> = {}) => ({
  summary: 'Fix PricingService timeout',
  filename: 'plan.json',
  action: 'fix',
  overlapScore: 0.45,
  sharedKeywords: ['PricingService'],
  sourceSnippets: [],
  ...overrides,
});

describe('planCorrelationMatchSchema', () => {
  it('parses a legacy keyword match without sharedTopics', () => {
    const parsed = planCorrelationMatchSchema.parse(createMockCorrelationMatch({ matchSource: 'keyword' }));
    expect(parsed.matchSource).toBe('keyword');
    expect(parsed.sharedTopics).toBeUndefined();
  });

  it('defaults matchSource to keyword when absent', () => {
    expect(planCorrelationMatchSchema.parse(createMockCorrelationMatch()).matchSource).toBe('keyword');
  });

  it.each(['topic', 'both'])('accepts matchSource %s with sharedTopics', matchSource => {
    const parsed = planCorrelationMatchSchema.parse(
      createMockCorrelationMatch({ matchSource, sharedTopics: ['continuation', 'stall'] })
    );
    expect(parsed.matchSource).toBe(matchSource);
    expect(parsed.sharedTopics).toEqual(['continuation', 'stall']);
  });

  it('rejects an unknown matchSource', () => {
    expect(planCorrelationMatchSchema.safeParse(createMockCorrelationMatch({ matchSource: 'other' })).success)
      .toBe(false);
  });
});

describe('packageManagerSchema', () => {
  it.each(['bun', 'deno', 'pnpm', 'yarn', 'npm'])('accepts %s', packageManager => {
    expect(packageManagerSchema.parse(packageManager)).toBe(packageManager);
  });

  it('rejects an unknown package manager', () => {
    expect(packageManagerSchema.safeParse('pip').success).toBe(false);
  });

  it('keeps deno as the conventions package manager', () => {
    const parsed = repoConventionsContextSchema.shape.packageManager.parse('deno');
    expect(parsed).toBe('deno');
  });
});
