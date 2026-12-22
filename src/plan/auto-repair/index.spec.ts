import type { ResolutionPlan } from '../../common/types/ai.schema';
import type { TestInfraContext } from '../../common/types/detection.schema';
import { validatePlanQuality } from '../../common/utils/plan-quality';
import { autoRepairPlan } from './index';

const mockTestInfra: TestInfraContext = {
  primary: 'node',
  ecosystems: [{
    ecosystem: 'node', nodeVersionMajor: 20, hasNodeTest: false, frameworks: ['jest'],
    scripts: {}, allScriptNames: [],
    testPatterns: {
      fileSuffix: '.spec', mockPrefix: 'mock', mockFactoryPrefix: 'createMock', describeStyle: 'nested',
      helperPaths: [], mockCleanup: null, diSetupPattern: null, errorHandlerExits: false,
    },
  }],
};

const createMockPlan = (extraStep?: string): ResolutionPlan => ({
  action: 'fix',
  summary: 'Clean up flag',
  steps: [
    { description: 'Remove `OLD_FLAG` from the config' },
    { description: 'Build the fixture with createOrderMock(input)' },
    ...(extraStep ? [{ description: extraStep }] : []),
  ],
  verification: { targeted: [{ id: 'exists', run: 'test -f src/config.ts', policy: 'enforced' }] },
  estimatedComplexity: 'low',
});

const violationsOf = (plan: ResolutionPlan) => validatePlanQuality({ plan, testInfra: mockTestInfra });
const ruleIdsOf = (plan: ResolutionPlan) => violationsOf(plan).map(violation => violation.ruleId);

describe('autoRepairPlan', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('when only mechanical violations are present', () => {
    it('repairs all three rules in order and re-validates clean of them', () => {
      const plan = createMockPlan();
      const violations = violationsOf(plan);

      const result = autoRepairPlan({ plan, violations, testInfra: mockTestInfra });

      expect(result.repairedRuleIds).toEqual(['needle-search-required', 'verification-allowlist', 'mock-factory-prefix']);
      expect(ruleIdsOf(result.plan)).not.toContain('needle-search-required');
      expect(ruleIdsOf(result.plan)).not.toContain('verification-allowlist');
      expect(ruleIdsOf(result.plan)).not.toContain('mock-factory-prefix');
    });
  });

  describe('when violations list only one rule', () => {
    it('applies only that repairer', () => {
      const plan = createMockPlan();
      const violations = violationsOf(plan).filter(violation => violation.ruleId === 'verification-allowlist');

      const result = autoRepairPlan({ plan, violations, testInfra: mockTestInfra });

      expect(result.repairedRuleIds).toEqual(['verification-allowlist']);
      expect(result.plan.steps).toEqual(plan.steps);
      expect(result.plan.verification?.targeted).toEqual([
        { id: 'exists', run: "bash -c 'test -f src/config.ts'", policy: 'enforced' },
      ]);
    });
  });

  describe('when a judgment rule is also violated', () => {
    it('still reports it after repair', () => {
      const plan = createMockPlan('Refactor the order handler');
      const violations = violationsOf(plan);

      const result = autoRepairPlan({ plan, violations, testInfra: mockTestInfra });

      expect(violations.map(violation => violation.ruleId)).toContain('rename-target-required');
      expect(result.repairedRuleIds).not.toContain('rename-target-required');
      expect(ruleIdsOf(result.plan)).toContain('rename-target-required');
    });
  });

  describe('when there are no violations', () => {
    it('returns no repaired ids and the same plan reference', () => {
      const plan = createMockPlan();

      const result = autoRepairPlan({ plan, violations: [], testInfra: mockTestInfra });

      expect(result.repairedRuleIds).toEqual([]);
      expect(result.plan).toBe(plan);
    });
  });
});
