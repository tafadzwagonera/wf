import {
  derivePlanRiskSeverity,
  formatPlanRisk,
  formatPlanRisks,
  normalizePlanRisk,
  normalizePlanRisks,
  parsePlanRiskLine,
} from './plan-risk';

describe('plan-risk', () => {
  describe('formatting risks', () => {
    it.each(['low', 'medium', 'high'] as const)('prefixes severity %s', severity => {
      expect(formatPlanRisk({ description: 'x', severity })).toBe(`[${severity}] x`);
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
      const risk = { description: '[plan-quality] x', severity: 'high' as const };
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
    it.each(['[high, risk 0.5] text', '[high,risk 0.5] text'])('parses %s', line => {
      expect(parsePlanRiskLine(line)).toEqual({ description: 'text', severity: 'high', risk: 0.5 });
    });

    it('parses a line without risk and leaves risk absent', () => {
      expect(parsePlanRiskLine('[high] text')).toEqual({ description: 'text', severity: 'high' });
    });

    it('formats the stated severity with risk', () => {
      expect(formatPlanRisk({ description: 'text', severity: 'high', risk: 0.5 })).toBe('[high, risk 0.5] text');
    });

    it('round-trips severity, risk and description', () => {
      const risk = { description: 'text', severity: 'high' as const, risk: 0.25 };
      expect(parsePlanRiskLine(formatPlanRisk(risk))).toEqual(risk);
    });

    it('drops an out-of-range risk but keeps severity and description', () => {
      expect(parsePlanRiskLine('[high, risk 7] text')).toEqual({ description: 'text', severity: 'high' });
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
});
