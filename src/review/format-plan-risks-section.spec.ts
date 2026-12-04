import { formatPlanRisksSection } from './format-plan-risks-section';

describe('formatPlanRisksSection', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns empty string when risks is undefined', () => {
    expect(formatPlanRisksSection(undefined)).toBe('');
  });

  it('returns empty string when risks is null', () => {
    expect(formatPlanRisksSection(null)).toBe('');
  });

  it('returns empty string when risks is an empty array', () => {
    expect(formatPlanRisksSection([])).toBe('');
  });

  it('returns a section with heading and one risk', () => {
    const risks = [{ description: 'Database migration might fail', severity: 'high' as const }];
    const result = formatPlanRisksSection(risks);
    expect(result).toContain('Known plan risks');
    expect(result).toContain('[high]');
    expect(result).toContain('Database migration might fail');
  });

  it('renders the risk probability when present', () => {
    expect(formatPlanRisksSection([{ description: 'd', severity: 'high', risk: 0.5 }])).toContain('- [high, risk 0.5] d');
  });

  it('renders a risk-less entry without probability', () => {
    expect(formatPlanRisksSection([{ description: 'd', severity: 'high' }])).toContain('- [high] d');
  });

  it('lists multiple risks', () => {
    const risks = Array.from({ length: 5 }, (_, i) => ({
      description: `Risk ${i + 1}`,
      severity: 'medium' as const,
    }));
    const result = formatPlanRisksSection(risks);
    expect(result).toContain('Known plan risks');
    expect(result).toContain('[medium] Risk 1');
    expect(result).toContain('[medium] Risk 5');
  });

  it('lists all risks without an omitted line', () => {
    const risks = Array.from({ length: 15 }, (_, i) => ({
      description: `Risk ${i + 1}`,
      severity: 'low' as const,
    }));
    const result = formatPlanRisksSection(risks);
    expect(result).toContain('[low] Risk 15');
    expect(result).not.toContain('omitted');
  });

  it('lists a high-tier risk placed last first', () => {
    const lines = formatPlanRisksSection([
      { description: 'a', severity: 'low' },
      { description: 'b', severity: 'medium' },
      { description: 'c', severity: 'high' },
    ]).split('\n');
    expect(lines.slice(1)).toEqual(['- [high] c', '- [medium] b', '- [low] a']);
  });

  it('keeps plan order within a tier', () => {
    const lines = formatPlanRisksSection([
      { description: 'first', severity: 'medium' },
      { description: 'second', severity: 'medium' },
    ]).split('\n');
    expect(lines.slice(1)).toEqual(['- [medium] first', '- [medium] second']);
  });

  it('sorts a medium risk with risk 0.3 below a medium risk with no risk', () => {
    const lines = formatPlanRisksSection([
      { description: 'unlikely', severity: 'medium', risk: 0.3 },
      { description: 'certain', severity: 'medium' },
    ]).split('\n');
    expect(lines.slice(1)).toEqual(['- [medium] certain', '- [medium, risk 0.3] unlikely']);
  });

  it('does not mutate the input array', () => {
    const risks = [
      { description: 'a', severity: 'low' as const },
      { description: 'b', severity: 'high' as const },
    ];
    formatPlanRisksSection(risks);
    expect(risks.map(risk => risk.description)).toEqual(['a', 'b']);
  });

  it('renders a demoted risk with both severities and an undemoted one plainly', () => {
    const result = formatPlanRisksSection([
      { description: 'Description', severity: 'high', risk: 0.7, evidenceDemotion: 'medium' },
      { description: 'Other', severity: 'high', risk: 0.7 },
    ]);

    expect(result).toContain('- [high \u2192 medium, risk 0.7] Description');
    expect(result).toContain('- [high, risk 0.7] Other');
  });

  it('sorts by the demoted tier', () => {
    const result = formatPlanRisksSection([
      { description: 'unverified-high', severity: 'high', unverified: true },
      { description: 'verified-medium', severity: 'medium' },
    ]);

    expect(result.indexOf('verified-medium')).toBeLessThan(result.indexOf('unverified-high'));
  });
});
