import type { ResolutionPlan } from '../../common/types/ai.schema';
import type { TestInfraContext } from '../../common/types/detection.schema';
import { validatePlanQuality } from '../../common/utils/plan-quality';
import { repairVerificationAllowlist } from './verification-allowlist';

const redirectPath = 'server/services/trust-payments/redirect-signature.ts';

const mockTestInfra: TestInfraContext = {
  primary: 'node',
  ecosystems: [{
    ecosystem: 'node', nodeVersionMajor: 20, hasNodeTest: false, frameworks: ['jest'],
    scripts: {}, allScriptNames: [],
  }],
};

const createMockPlan = (run: string): ResolutionPlan => ({
  action: 'fix',
  summary: 'Add signature helper',
  steps: [{ description: `Create \`${redirectPath}\` with the signature helper` }],
  affectedFiles: [{ filePath: redirectPath, status: 'to-create' }],
  verification: { targeted: [{ id: 'exists', run, policy: 'enforced', reason: 'file must exist' }] },
  estimatedComplexity: 'low',
});

describe('repairVerificationAllowlist', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('when a run is a bare test -f on a safe path', () => {
    it('wraps it in bash -c and keeps the other entry fields', () => {
      const repaired = repairVerificationAllowlist(createMockPlan(`test -f ${redirectPath}`));

      expect(repaired.verification?.targeted).toEqual([{
        id: 'exists',
        run: `bash -c 'test -f ${redirectPath}'`,
        policy: 'enforced',
        reason: 'file must exist',
      }]);
    });

    it('clears both the allowlist and the existence-check rules', () => {
      const repaired = repairVerificationAllowlist(createMockPlan(`test -f ${redirectPath}`));

      const ruleIds = validatePlanQuality({ plan: repaired, testInfra: mockTestInfra }).map(v => v.ruleId);

      expect(ruleIds).not.toContain('verification-allowlist');
      expect(ruleIds).not.toContain('existence-check-required');
    });
  });

  describe('when the path or command is not safe to wrap', () => {
    it.each([
      `test -f src/it's.ts`,
      'test -f src/a b.ts',
      'test -f src/$HOME.ts',
      'test -d src',
      'test -f a.ts && yarn build',
    ])('returns the plan unchanged for %s', run => {
      const plan = createMockPlan(run);

      expect(repairVerificationAllowlist(plan)).toBe(plan);
    });
  });

  describe('when repeated or when nothing matched', () => {
    it('returns the same reference when nothing matched', () => {
      const plan = createMockPlan('yarn test');

      expect(repairVerificationAllowlist(plan)).toBe(plan);
    });

    it('yields an equal plan on a second call', () => {
      const once = repairVerificationAllowlist(createMockPlan(`test -f ${redirectPath}`));

      expect(repairVerificationAllowlist(once)).toEqual(once);
    });
  });
});
