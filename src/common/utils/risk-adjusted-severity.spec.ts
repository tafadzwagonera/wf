import {
  deriveRiskAdjustedSeverity, formatIssueLabel, isBlockingIssue, isDocumentationIssue, resolveDisplayedSeverity,
} from './risk-adjusted-severity';

describe('deriveRiskAdjustedSeverity', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['high', undefined, 'high'],
    ['high', 1, 'high'],
    ['high', 0.7, 'high'],
    ['high', 0.5, 'medium'],
    ['high', 0.3, 'low'],
    ['high', 0, 'low'],
    ['medium', undefined, 'medium'],
    ['medium', 1, 'medium'],
    ['medium', 0.6, 'medium'],
    ['medium', 0.5, 'low'],
    ['low', undefined, 'low'],
    ['low', 1, 'low'],
    ['low', 0.1, 'low'],
  ] as const)('maps %s with risk %s to %s', (severity, risk, expected) => {
    expect(deriveRiskAdjustedSeverity({ severity, risk })).toBe(expected);
  });
});

describe('formatIssueLabel', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns no label when the issue carries no risk and does not block', () => {
    expect(formatIssueLabel({ severity: 'high', unverified: true })).toBe('');
  });

  it.each([
    ['medium', 0.5, '[risk 0.5] '],
    ['medium', 0.1, '[risk 0.1] '],
    ['high', 0.4, '[risk 0.4] '],
  ] as const)('labels unverified %s with risk %s as %s', (severity, risk, expected) => {
    expect(formatIssueLabel({ severity, risk, unverified: true })).toBe(expected);
  });

  it('never shows the severity word or a downgrade arrow', () => {
    expect(formatIssueLabel({ severity: 'high', risk: 0.5 })).toBe('[risk 0.5, blocking] ');
  });

  it('marks a risk-demoted issue that still blocks', () => {
    expect(formatIssueLabel({ severity: 'high', risk: 0.3 })).toBe('[risk 0.3, blocking] ');
  });

  it('leaves an issue below the gate without a blocking marker', () => {
    expect(formatIssueLabel({ severity: 'medium', risk: 0.1 })).toBe('[risk 0.1] ');
  });

  it('marks a risk-less warning as blocking', () => {
    expect(formatIssueLabel({ severity: 'medium' })).toBe('[blocking] ');
  });

  it('shows only the risk for an evidence-demoted issue below the gate', () => {
    expect(formatIssueLabel({ severity: 'high', risk: 0.5, evidenceDemotion: 'low' })).toBe('[risk 0.5] ');
  });

  it('keeps blocking for an evidence-demoted issue that still holds a warning', () => {
    expect(formatIssueLabel({ severity: 'high', risk: 0.5, evidenceDemotion: 'medium' }))
      .toBe('[risk 0.5, blocking] ');
  });

  it.each([
    ['medium', 0.9, { origin: 'documentation' }],
    ['medium', 0.9, { origin: 'comment-policy' }],
    ['high', 0.5, { origin: 'documentation' }],
    ['medium', 0.9, { file: 'README.md' }],
    ['high', 0.5, { file: 'docs/spec.md' }],
  ] as const)('omits the label for documentation issue %s with risk %s %j', (severity, risk, extra) => {
    expect(formatIssueLabel({ severity, risk, ...extra })).toBe('');
  });
});

describe('deriveRiskAdjustedSeverity for documentation issues', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    [{ origin: 'documentation' }],
    [{ origin: 'comment-policy' }],
    [{ file: 'README.md' }],
  ] as const)('returns the stated severity without risk weighting for %j', extra => {
    expect(deriveRiskAdjustedSeverity({ severity: 'high', risk: 0.3, ...extra })).toBe('high');
  });
});

describe('deriveRiskAdjustedSeverity for unverified issues', () => {
  it('returns info for an unverified error', () => {
    expect(deriveRiskAdjustedSeverity({ severity: 'high', unverified: true })).toBe('low');
  });

  it('keeps warning for an unverified documentation issue', () => {
    expect(deriveRiskAdjustedSeverity({ severity: 'medium', origin: 'documentation', unverified: true }))
      .toBe('medium');
  });
});

describe('isBlockingIssue', () => {
  it.each([
    [{ severity: 'medium', risk: 0.19 }, false],
    [{ severity: 'medium', risk: 0.2 }, true],
    [{ severity: 'medium' }, true],
    [{ severity: 'high', risk: 1, origin: 'documentation' }, false],
    [{ severity: 'low', risk: 0.9 }, false],
    [{ severity: 'medium', risk: 0.2, unverified: true }, false],
    [{ severity: 'high', risk: 0.5, unverified: true }, false],
    [{ severity: 'high', risk: 0.5, unverified: false }, true],
  ] as const)('classifies %j as blocking=%s', (issue, expected) => {
    expect(isBlockingIssue(issue)).toBe(expected);
  });
});

describe('isDocumentationIssue', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    [{ origin: 'documentation' }, true],
    [{ origin: 'comment-policy' }, true],
    [{ file: 'README.md' }, true],
    [{ file: 'README.MD' }, true],
    [{ file: 'src/a.ts' }, false],
    [{ file: 'src/a.ts', origin: undefined }, false],
    [{}, false],
  ] as const)('classifies %j as %s', (issue, expected) => {
    expect(isDocumentationIssue(issue)).toBe(expected);
  });
});

describe('deriveRiskAdjustedSeverity with evidence demotion', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('applies risk weighting to demoted severity when evidenceDemotion is set', () => {
    expect(deriveRiskAdjustedSeverity({ severity: 'high', risk: 0.5, evidenceDemotion: 'medium' })).toBe('low');
  });

  it('uses demoted severity for risk assessment, not original', () => {
    expect(deriveRiskAdjustedSeverity({ severity: 'high', risk: 0.3, evidenceDemotion: 'medium' })).toBe('low');
  });

  it('takes unverified precedence over evidenceDemotion', () => {
    expect(deriveRiskAdjustedSeverity({ severity: 'high', risk: 0.5, unverified: true, evidenceDemotion: 'medium' }))
      .toBe('low');
  });
});

describe('isBlockingIssue with evidence demotion', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('uses demoted severity for blocking decision when only evidenceDemotion is set', () => {
    expect(isBlockingIssue({ severity: 'high', risk: 0.5, evidenceDemotion: 'low' })).toBe(false);
  });

  it('does not block when unverified, whatever the evidence demotion', () => {
    expect(isBlockingIssue({ severity: 'high', risk: 0.5, unverified: true, evidenceDemotion: 'low' })).toBe(false);
  });

  it('applies demoted severity blocking check', () => {
    expect(isBlockingIssue({ severity: 'high', risk: 0.5, evidenceDemotion: 'medium' })).toBe(true);
  });
});

describe('resolveDisplayedSeverity with evidence demotion', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('shows the demoted severity for an evidence-demoted error that still blocks', () => {
    expect(resolveDisplayedSeverity({ severity: 'high', evidenceDemotion: 'medium', risk: 0.5 })).toBe('medium');
  });

  it('shows info for an unverified error because it no longer blocks', () => {
    expect(resolveDisplayedSeverity({ severity: 'high', unverified: true, risk: 0.5 })).toBe('low');
  });
});
