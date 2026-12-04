import type { PlanRisk } from '../common/types/ai.schema';
import { verifyPlanRiskEvidence } from './verify-plan-risk-evidence';

const fileLines = ['alpha', 'beta', 'gamma', ...Array.from({ length: 30 }, (_, i) => `filler ${i}`), 'delta'];

const createMockReader = () =>
  jest.fn((file: string) => (file === 'src/a.ts' ? fileLines : undefined));

const goodCitation = { file: 'src/a.ts', line: 2, quote: 'beta' };
const badCitation = { file: 'src/a.ts', line: 2, quote: 'not there' };
const unreadableCitation = { file: 'src/missing.ts', line: 1, quote: 'x' };

const createMockRisk = (overrides: Partial<PlanRisk> = {}): PlanRisk => ({
  description: 'd',
  severity: 'high',
  ...overrides,
});

describe('verifyPlanRiskEvidence', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('citation verification', () => {
    it('keeps matching citations and counts dropped ones', () => {
      const result = verifyPlanRiskEvidence(
        [createMockRisk({ severity: 'low', evidence: [goodCitation, badCitation, unreadableCitation] })],
        createMockReader(),
      );

      expect(result.risks[0].evidence).toEqual([goodCitation]);
      expect(result.droppedCount).toBe(2);
    });

    it('corrects the line when the quote is 8 lines away and drops it at 15', () => {
      const near = { file: 'src/a.ts', line: 10, quote: 'beta' };
      const far = { file: 'src/a.ts', line: 17, quote: 'beta' };
      const result = verifyPlanRiskEvidence(
        [createMockRisk({ severity: 'low', evidence: [near, far] })],
        createMockReader(),
      );

      expect(result.risks[0].evidence).toEqual([{ file: 'src/a.ts', line: 2, quote: 'beta' }]);
      expect(result.droppedCount).toBe(1);
    });

    it('reads each distinct file once', () => {
      const reader = createMockReader();

      verifyPlanRiskEvidence(
        [createMockRisk({ evidence: [goodCitation, goodCitation], entryPointTrace: [goodCitation] })],
        reader,
      );

      expect(reader.mock.calls).toHaveLength(1);
    });

    it('returns an empty result for undefined risks', () => {
      expect(verifyPlanRiskEvidence(undefined, createMockReader()))
        .toEqual({ risks: [], droppedCount: 0, unverifiedIndexes: [] });
    });
  });

  describe('graduated demotion', () => {
    it('leaves a high risk with verified evidence and trace unchanged', () => {
      const result = verifyPlanRiskEvidence(
        [createMockRisk({ evidence: [goodCitation], entryPointTrace: [goodCitation] })],
        createMockReader(),
      );

      expect(result.risks[0].evidenceDemotion).toBeUndefined();
      expect(result.risks[0].unverified).toBeUndefined();
      expect(result.unverifiedIndexes).toEqual([]);
    });

    it('demotes a high risk without a trace to medium', () => {
      const result = verifyPlanRiskEvidence([createMockRisk({ evidence: [goodCitation] })], createMockReader());

      expect(result.risks[0].evidenceDemotion).toBe('medium');
      expect(result.risks[0].unverified).toBeUndefined();
    });

    it('clears an unverifiable trace and demotes to medium', () => {
      const result = verifyPlanRiskEvidence(
        [createMockRisk({ evidence: [goodCitation], entryPointTrace: [goodCitation, badCitation] })],
        createMockReader(),
      );

      expect(result.risks[0].entryPointTrace).toBeUndefined();
      expect(result.risks[0].evidenceDemotion).toBe('medium');
      expect(result.droppedCount).toBe(1);
    });

    it('demotes a high risk with failed evidence to low and marks it unverified', () => {
      const result = verifyPlanRiskEvidence(
        [createMockRisk({ evidence: [badCitation], entryPointTrace: [goodCitation] })],
        createMockReader(),
      );

      expect(result.risks[0].evidenceDemotion).toBe('low');
      expect(result.risks[0].unverified).toBe(true);
      expect(result.unverifiedIndexes).toEqual([0]);
    });

    it('demotes a medium risk without surviving evidence to low and marks it unverified', () => {
      const result = verifyPlanRiskEvidence([createMockRisk({ severity: 'medium' })], createMockReader());

      expect(result.risks[0].evidenceDemotion).toBe('low');
      expect(result.risks[0].unverified).toBe(true);
      expect(result.unverifiedIndexes).toEqual([0]);
    });

    it('leaves a medium risk with verified evidence unchanged', () => {
      const result = verifyPlanRiskEvidence(
        [createMockRisk({ severity: 'medium', evidence: [goodCitation] })],
        createMockReader(),
      );

      expect(result.risks[0].evidenceDemotion).toBeUndefined();
    });

    it('leaves a low risk without evidence unchanged', () => {
      const result = verifyPlanRiskEvidence([createMockRisk({ severity: 'low' })], createMockReader());

      expect(result.risks[0].evidenceDemotion).toBeUndefined();
      expect(result.unverifiedIndexes).toEqual([]);
    });

    it.each([
      ['medium', '[plan-quality] something'],
      ['high', '[plan-quality] something'],
      ['medium', 'Unverified assumption: the queue retries'],
      ['high', 'Unverified assumption: the queue retries'],
    ] as const)('exempts a %s risk described as "%s"', (severity, description) => {
      const result = verifyPlanRiskEvidence([createMockRisk({ severity, description })], createMockReader());

      expect(result.risks[0].evidenceDemotion).toBeUndefined();
      expect(result.risks[0].unverified).toBeUndefined();
      expect(result.unverifiedIndexes).toEqual([]);
    });
  });
});
