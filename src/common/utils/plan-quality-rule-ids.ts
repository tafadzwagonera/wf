export const planQualityRuleIds = [
  'needle-search-required',
  'rename-target-required',
  'test-call-assertion-required',
  'shell-unsafe-verification-command',
  'impossible-early-exit',
  'pre-implementation-observation',
  'existence-check-required',
  'verification-allowlist',
  'verification-inline-allowlist-drift',
  'terraform-fmt-scope',
  'test-file-suffix',
  'mock-cleanup-convention',
  'mock-factory-prefix',
  'phase-ownership',
  'phase-file-coverage',
  'phase-size-cap',
  'plan-size-cap',
  'plan-size-ceiling',
  'search-scope',
  'search-scope-uninspected',
] as const;

export type PlanQualityRuleId = (typeof planQualityRuleIds)[number];

export type LegacyPlanQualityRuleId = `legacy-${string}`;
