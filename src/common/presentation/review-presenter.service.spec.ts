import chalk from 'chalk';
import { ReviewPresenter } from './review-presenter.service';

const mockReview = {
  summary: 'All looks good',
  issues: [],
  suggestions: [],
  approved: true,
  callStack: [],
  stateTransition: {},
};

describe('ReviewPresenter', () => {
  afterEach(() => jest.restoreAllMocks());

  it('renders full review with summary, severity-colored issues, suggestions, and verdict', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({
      ...mockReview,
      issues: [
        { severity: 'warning', message: 'Unused variable', file: 'src/auth.ts', line: 42 },
      ],
      suggestions: ['Remove dead code'],
    });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('All looks good');
    expect(output).toContain('warning');
    expect(output).toContain('Unused variable');
    expect(output).toContain('src/auth.ts');
    expect(output).toContain('Remove dead code');
    expect(output).toContain('Approved');
  });

  it('renders the risk and risk-adjusted severity on issues that carry a risk', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({
      ...mockReview,
      issues: [
        { severity: 'error', risk: 0.5, message: 'Unlikely regression', file: 'src/auth.ts', line: 42 },
      ],
    });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('[error → warning (risk 0.5)] Unlikely regression');
  });

  it('renders green checkmark for approved reviews', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({ ...mockReview, approved: true });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('✔');
    expect(output).toContain('Approved');
  });

  it('renders red cross and warning for rejected reviews', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({
      ...mockReview,
      approved: false,
      modelApproved: false,
      approvalReason: 'Scope is unclear',
      issues: [{ severity: 'error', message: 'Bug', file: 'src/a.ts', line: 1 }],
    });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('✗');
    expect(output).toContain('Changes requested: model veto — Scope is unclear; 1 blocking issue(s)');
    expect(output).toContain('⚠ Address the issues above');
  });

  it('renders the veto warning when only the model blocked the review', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({
      ...mockReview, approved: false, modelApproved: false, approvalReason: 'Scope is unclear', issues: [],
    });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('Changes requested: model veto — Scope is unclear');
    expect(output).toContain('⚠ The reviewer vetoed approval; see the reason on the verdict line');
    expect(output).not.toContain('Address the issues above');
  });

  it.each([
    ['blocking unverified warning at risk 0.5', { severity: 'warning', risk: 0.5, unverified: true }, '\u001b[33m'],
    ['non-blocking warning at risk 0.1', { severity: 'warning', risk: 0.1 }, '\u001b[34m'],
  ] as const)('colours a %s by its blocking status', (_label, issue, expectedCode) => {
    const originalLevel = chalk.level;
    chalk.level = 1;
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({ ...mockReview, issues: [{ ...issue, message: 'Row', file: 'src/a.ts', line: 1 }] });

    chalk.level = originalLevel;
    const row = consoleLogSpy.mock.calls.flat().map(String).find(line => line.includes('Row'));
    expect(row?.startsWith(expectedCode)).toBe(true);
  });

  it('labels an unverified warning at risk 0.5 as blocking', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({
      ...mockReview,
      issues: [{ severity: 'warning', risk: 0.5, unverified: true, message: 'Unproven', file: 'src/a.ts', line: 1 }],
    });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('[warning → info (unverified, risk 0.5, blocking)] Unproven');
  });

  it('colours a blocking unverified warning as a warning, not as info', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const previousLevel = chalk.level;
    chalk.level = 1;
    const row = '  [warning → info (unverified, risk 0.5, blocking)] Unproven';
    const warningRow = chalk.yellow(row);
    const infoRow = chalk.blue(row);
    const presenter = new ReviewPresenter();

    try {
      presenter.displayReview({
        ...mockReview,
        issues: [{ severity: 'warning', risk: 0.5, unverified: true, message: 'Unproven', file: 'src/a.ts', line: 1 }],
      });
    } finally {
      chalk.level = previousLevel;
    }

    const output = consoleLogSpy.mock.calls.flat().map(String);
    expect(output).toContain(warningRow);
    expect(output).not.toContain(infoRow);
  });

  it('renders "No issues found" when issues array is empty', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({ ...mockReview, issues: [] });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('No issues found');
  });

  it('renders "No suggestions" when suggestions array is empty', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({ ...mockReview, suggestions: [] });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('No suggestions');
  });

  it('renders an Evidence line for an issue carrying citations', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({
      ...mockReview,
      issues: [{
        severity: 'warning',
        message: 'Missing null check',
        evidence: [{ file: 'src/repository.ts', line: 88, note: 'find() returns undefined' }],
      }],
    });

    const evidenceCalls = consoleLogSpy.mock.calls.filter(([line]) => String(line).includes('Evidence:'));
    expect(evidenceCalls).toHaveLength(1);
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('Evidence: src/repository.ts:88 \u2014 find() returns undefined')
    );
  });

  it('renders a UI evidence line for an issue carrying UI citations', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({
      ...mockReview,
      issues: [{
        severity: 'warning',
        message: 'Heading missing',
        uiEvidence: [{ scenario: 'title', file: 'screenshot-1.png', note: 'no h1' }],
      }],
    });

    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('UI evidence: title/screenshot-1.png \u2014 no h1')
    );
  });

  it('renders colorized call stack tree when call stack has nodes', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({
      ...mockReview,
      callStack: [{ frame: 'handleAuth (src/auth.ts:10)', children: [] }],
    });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('Call Stack');
    expect(output).toContain('handleAuth');
  });

  it('renders muted fallback when call stack is empty', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({ ...mockReview, callStack: [] });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('(no structured call stack was returned)');
  });

  it('returns plain-text notes without ANSI codes when colorized is false', () => {
    const presenter = new ReviewPresenter();
    // eslint-disable-next-line no-control-regex
    const ansiPattern = /\x1B\[[0-9;]*m/;

    const notes = presenter.formatTraceSectionNotes(
      { ...mockReview, executionMode: 'standard' },
      false,
      'call stack'
    );

    for (const note of notes) {
      expect(note).not.toMatch(ansiPattern);
    }
    expect(notes.join('\n')).toContain('Provenance:');
  });

  it('does not leak array indices into the colorized provenance output', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({
      ...mockReview,
      callStack: [{ frame: 'handleAuth (src/auth.ts:10)', children: [] }],
      executionMode: 'cli',
      traceProvenance: 'evidence-based',
    });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).not.toMatch(/Execution mode: \w+ \d/);
    expect(output).toContain('Execution mode: cli');
    expect(output).toContain('Provenance: evidence-based');
  });

  it('labels repaired reviews in the provenance output', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({
      ...mockReview,
      executionMode: 'standard',
      repairStrategy: 'validation',
      traceProvenance: 'best-effort',
    } as any);

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('Repair strategy: validation');
  });
});
