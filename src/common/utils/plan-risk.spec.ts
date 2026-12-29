import { assessRiskTier } from './risk-assessment';
import {
  derivePlanRiskSeverity,
  formatPlanRisk,
  formatPlanRiskWithEvidence,
  formatPlanRisks,
  normalizePlanRisk,
  normalizePlanRisks,
  parsePlanRiskLine,
} from './plan-risk';

describe('plan-risk', () => {
  describe('formatting risks', () => {
    it.each(['low', 'medium', 'high'] as const)('prefixes severity %s', severity => {
      expect(formatPlanRisk({ description: 'x', severity })).toBe(`[${severity}, 1] x`);
    });

    it('formats undefined risks as empty list', () => {
      expect(formatPlanRisks(undefined)).toEqual([]);
    });
  });

  describe('parsing risk lines', () => {
    it.each(['low', 'medium', 'high'] as const)('parses severity %s', severity => {
      expect(parsePlanRiskLine(`[${severity}] some risk`)).toEqual({ description: 'some risk', severity });
    });

    it('parses case-insensitively', () => {
      expect(parsePlanRiskLine('[High] big')).toEqual({ description: 'big', severity: 'high' });
    });

    it('treats plain strings as medium', () => {
      expect(parsePlanRiskLine('plain')).toEqual({ description: 'plain', severity: 'medium' });
    });

    it('keeps plan-quality prefix in description', () => {
      expect(parsePlanRiskLine('[plan-quality] x')).toEqual({ description: '[plan-quality] x', severity: 'medium' });
    });

    it('round-trips formatted risks', () => {
      const risk = { description: '[plan-quality] x', severity: 'high' as const, risk: 1 };
      expect(parsePlanRiskLine(formatPlanRisk(risk))).toEqual(risk);
    });
  });

  describe('normalizing risks', () => {
    it('keeps valid object risks', () => {
      expect(normalizePlanRisk({ description: 'd', severity: 'low' })).toEqual({ description: 'd', severity: 'low' });
    });

    it('coerces invalid severity to medium', () => {
      expect(normalizePlanRisk({ description: 'd', severity: 'urgent' })).toEqual({
        description: 'd',
        severity: 'medium',
      });
    });

    it('parses string risks', () => {
      expect(normalizePlanRisk('[low] d')).toEqual({ description: 'd', severity: 'low' });
    });

    it('stringifies numbers', () => {
      expect(normalizePlanRisk(5)).toEqual({ description: '5', severity: 'medium' });
    });

    it('serialises objects without a description instead of printing [object Object]', () => {
      expect(normalizePlanRisk({ text: 'x' })).toEqual({ description: '{"text":"x"}', severity: 'medium' });
    });

    it('returns undefined for null', () => {
      expect(normalizePlanRisks(null)).toBeUndefined();
    });
  });

  describe('risk probability', () => {
    it.each(['[high, 0.5] text', '[high,0.5] text', '[high, risk 0.5] text'])('parses %s', line => {
      expect(parsePlanRiskLine(line)).toEqual({ description: 'text', severity: 'high', risk: 0.5 });
    });

    it('parses a line without risk and leaves risk absent', () => {
      expect(parsePlanRiskLine('[high] text')).toEqual({ description: 'text', severity: 'high' });
    });

    it('formats the stated severity with the bare risk number', () => {
      expect(formatPlanRisk({ description: 'text', severity: 'high', risk: 0.5 })).toBe('[high, 0.5] text');
    });

    it('formats a missing risk as 1, the certain default', () => {
      expect(formatPlanRisk({ description: 'text', severity: 'low' })).toBe('[low, 1] text');
    });

    it('round-trips severity, risk and description', () => {
      const risk = { description: 'text', severity: 'high' as const, risk: 0.25 };
      expect(parsePlanRiskLine(formatPlanRisk(risk))).toEqual(risk);
    });

    it('drops an out-of-range risk but keeps severity and description', () => {
      expect(parsePlanRiskLine('[high, 7] text')).toEqual({ description: 'text', severity: 'high' });
    });

    it('keeps a valid risk from JSON objects', () => {
      expect(normalizePlanRisk({ description: 'd', severity: 'high', risk: 0.4 })).toEqual({
        description: 'd',
        severity: 'high',
        risk: 0.4,
      });
    });

    it.each([1.5, 'high', null])('drops invalid JSON risk %s', risk => {
      expect(normalizePlanRisk({ description: 'd', severity: 'high', risk })).toEqual({
        description: 'd',
        severity: 'high',
      });
    });

    it('derives a lower tier from the risk', () => {
      expect(derivePlanRiskSeverity({ severity: 'high', risk: 0.5 })).toBe('medium');
    });

    it('returns the stated severity when risk is missing', () => {
      expect(derivePlanRiskSeverity({ severity: 'high' })).toBe('high');
    });
  });

  describe('risk evidence', () => {
    const citation = { file: 'src/a.ts', line: 3, note: 'n' };

    it('keeps a valid evidence array', () => {
      expect(normalizePlanRisk({ description: 'x', severity: 'high', evidence: [citation] }).evidence).toEqual([
        citation,
      ]);
    });

    it.each([[[{ file: 'x' }]], [[]]])('drops evidence %j', evidence => {
      expect(normalizePlanRisk({ description: 'x', severity: 'high', evidence })).not.toHaveProperty('evidence');
    });

    it('renders each citation as an indented Evidence sub-line under the risk', () => {
      expect(formatPlanRiskWithEvidence({ description: 'x', severity: 'high', risk: 0.5, evidence: [citation] })).toBe(
        '[high, 0.5] x\n  - Evidence: src/a.ts:3 \u2014 n',
      );
    });

    it('renders a risk without evidence as the plain risk string', () => {
      expect(formatPlanRiskWithEvidence({ description: 'x', severity: 'low' })).toBe('[low, 1] x');
    });

    it('formats an evidenced risk like one without evidence', () => {
      expect(formatPlanRisk({ description: 'x', severity: 'high', risk: 0.5, evidence: [citation] })).toBe(
        formatPlanRisk({ description: 'x', severity: 'high', risk: 0.5 }),
      );
    });
  });

  describe('evidence demotion', () => {
    it('uses the demoted severity as the impact tier', () => {
      expect(derivePlanRiskSeverity({ severity: 'high', risk: 0.9, evidenceDemotion: 'medium' }))
        .toBe(assessRiskTier({ impact: 'medium', risk: 0.9 }));
      expect(derivePlanRiskSeverity({ severity: 'high', risk: 0.9 })).toBe('high');
    });

    it('returns low for an unverified risk', () => {
      expect(derivePlanRiskSeverity({ severity: 'high', risk: 0.9, unverified: true })).toBe('low');
    });

    it('labels a demoted risk with the stated severity and no arrow', () => {
      expect(formatPlanRisk({ description: 'D', severity: 'high', risk: 0.7, evidenceDemotion: 'medium' }))
        .toBe('[high, 0.7] D');
      expect(formatPlanRisk({ description: 'D', severity: 'high', evidenceDemotion: 'medium' }))
        .toBe('[high, 1] D');
    });

    it('marks unverified and insufficient evidence on the first line', () => {
      const unverified = formatPlanRiskWithEvidence({
        description: 'D', severity: 'high', unverified: true, evidenceDemotion: 'low',
      });
      const demoted = formatPlanRiskWithEvidence({ description: 'D', severity: 'high', evidenceDemotion: 'medium' });

      expect(unverified.split('\n')[0]).toMatch(/ \(unverified\)$/);
      expect(demoted.split('\n')[0]).toMatch(/ \(insufficient evidence\)$/);
    });

    it('keeps wf-set fields when normalising a stored risk', () => {
      const entryPointTrace = [{ file: 'a.ts', line: 1, quote: 'q' }];

      expect(normalizePlanRisk({
        description: 'd', severity: 'high', unverified: true, evidenceDemotion: 'low', entryPointTrace,
      })).toEqual({
        description: 'd', severity: 'high', unverified: true, evidenceDemotion: 'low', entryPointTrace,
      });
    });
  });
});
