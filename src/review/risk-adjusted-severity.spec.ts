import {
  deriveRiskAdjustedSeverity, formatIssueSeverityLabel, isBlockingIssue, isDocumentationIssue,
} from './risk-adjusted-severity';

describe('deriveRiskAdjustedSeverity', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['error', undefined, 'error'],
    ['error', 1, 'error'],
    ['error', 0.7, 'error'],
    ['error', 0.5, 'warning'],
    ['error', 0.3, 'info'],
    ['error', 0, 'info'],
    ['warning', undefined, 'warning'],
    ['warning', 1, 'warning'],
    ['warning', 0.6, 'warning'],
    ['warning', 0.5, 'info'],
    ['info', undefined, 'info'],
    ['info', 1, 'info'],
    ['info', 0.1, 'info'],
  ] as const)('maps %s with risk %s to %s', (severity, risk, expected) => {
    expect(deriveRiskAdjustedSeverity({ severity, risk })).toBe(expected);
  });
});

describe('formatIssueSeverityLabel', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns the bare severity when the issue carries no risk', () => {
    expect(formatIssueSeverityLabel({ severity: 'error' })).toBe('error');
  });

  it.each([
    ['warning', 0.5, 'warning → info (unverified, risk 0.5, blocking)'],
    ['warning', undefined, 'warning → info (unverified, blocking)'],
    ['warning', 0.1, 'warning → info (unverified, risk 0.1)'],
    ['error', 0.4, 'error → info (unverified, risk 0.4, blocking)'],
  ] as const)('labels unverified %s with risk %s as %s', (severity, risk, expected) => {
    expect(formatIssueSeverityLabel({ severity, risk, unverified: true })).toBe(expected);
  });

  it('marks a risk-demoted issue that still blocks', () => {
    expect(formatIssueSeverityLabel({ severity: 'error', risk: 0.3 })).toBe('error → info (risk 0.3, blocking)');
  });

  it('leaves a demoted issue below the gate without a blocking marker', () => {
    expect(formatIssueSeverityLabel({ severity: 'warning', risk: 0.1 })).toBe('warning → info (risk 0.1)');
  });

  it('keeps the plain severity for an unverified documentation issue', () => {
    expect(formatIssueSeverityLabel({ severity: 'warning', origin: 'documentation', unverified: true }))
      .toBe('warning');
  });

  it('keeps the existing label when unverified is false', () => {
    expect(formatIssueSeverityLabel({ severity: 'error', risk: 0.9, unverified: false })).toBe('error (risk 0.9)');
  });

  it('appends the risk when the adjusted severity matches the reported one', () => {
    expect(formatIssueSeverityLabel({ severity: 'error', risk: 0.9 })).toBe('error (risk 0.9)');
  });

  it('shows the demotion when risk lowers the severity', () => {
    expect(formatIssueSeverityLabel({ severity: 'error', risk: 0.5 })).toBe('error → warning (risk 0.5)');
  });

  it.each([
    ['warning', 0.9, { origin: 'documentation' }, 'warning'],
    ['warning', 0.9, { origin: 'comment-policy' }, 'warning'],
    ['error', 0.5, { origin: 'documentation' }, 'error'],
    ['warning', 0.9, { file: 'README.md' }, 'warning'],
    ['error', 0.5, { file: 'docs/spec.md' }, 'error'],
  ] as const)('omits risk and demotion for documentation issue %s with risk %s %j', (
    severity, risk, extra, expected
  ) => {
    expect(formatIssueSeverityLabel({ severity, risk, ...extra })).toBe(expected);
  });

  it.each([
    ['error', 0.9, 'error (risk 0.9)'],
    ['error', 0.5, 'error → warning (risk 0.5)'],
  ] as const)('keeps the risk label for code issue %s with risk %s', (severity, risk, expected) => {
    expect(formatIssueSeverityLabel({ severity, risk, file: 'src/a.ts' })).toBe(expected);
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
    expect(deriveRiskAdjustedSeverity({ severity: 'error', risk: 0.3, ...extra })).toBe('error');
  });
});

describe('deriveRiskAdjustedSeverity for unverified issues', () => {
  it('returns info for an unverified error', () => {
    expect(deriveRiskAdjustedSeverity({ severity: 'error', unverified: true })).toBe('info');
  });

  it('keeps warning for an unverified documentation issue', () => {
    expect(deriveRiskAdjustedSeverity({ severity: 'warning', origin: 'documentation', unverified: true }))
      .toBe('warning');
  });
});

describe('isBlockingIssue', () => {
  it.each([
    [{ severity: 'warning', risk: 0.19 }, false],
    [{ severity: 'warning', risk: 0.2 }, true],
    [{ severity: 'warning' }, true],
    [{ severity: 'error', risk: 1, origin: 'documentation' }, false],
    [{ severity: 'info', risk: 0.9 }, false],
    [{ severity: 'warning', risk: 0.2, unverified: true }, true],
    [{ severity: 'error', risk: 0.5, unverified: true }, true],
    [{ severity: 'warning', risk: 0.1, unverified: true }, false],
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
