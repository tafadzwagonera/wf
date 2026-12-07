import { createAnsiPalette } from '../testing/ansi-palette';
import { ReviewPresenter } from './review-presenter.service';
import { ConsolaService } from './consola.service';
import { colors } from './theme';
import { stripAnsi } from 'consola/utils';
import { Test } from '@nestjs/testing';
import * as path from 'path';
import { getWfLogDir } from '../utils/wf-paths';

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

  it('writes the review through the presentation service', () => {
    const mockPrint = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
    new ReviewPresenter().displayReview(mockReview);
    expect(mockPrint.mock.calls.map(call => stripAnsi(call[0]))).toContain('Summary:');
  });

  it('renders full review with summary, severity-colored issues, suggestions, and verdict', () => {
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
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

  it('renders a UI verification block with scenarios, failing step and evidence folder', () => {
    const mockPrint = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);

    new ReviewPresenter().displayReview(mockReview, {
      status: 'ran',
      evidenceDir: '/evidence/latest',
      scenarios: [
        { name: 'Home', slug: 'home', route: '/', status: 'passed', durationMs: 5, steps: [] },
        {
          name: 'Login', slug: 'login', route: '/login', status: 'failed', durationMs: 7,
          steps: [{ index: 0, action: 'click', status: 'failed', error: 'button not found' }],
        },
      ],
    });

    expect(mockPrint).toHaveBeenCalled();
    const output = mockPrint.mock.calls.map(call => stripAnsi(String(call[0]))).join('\n');
    expect(output).toContain('UI verification');
    expect(output).toContain('Home: Passed');
    expect(output).toContain('Login: Failed');
    expect(output).toContain('Failed step: click: button not found');
    expect(output).toContain('Evidence folder: /evidence/latest');
  });

  it.each([
    ['timeout', 'Timed out'],
    ['error', 'Error'],
  ] as const)('renders a %s scenario in the UI verification block', (status, word) => {
    const mockPrint = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);

    new ReviewPresenter().displayReview(mockReview, {
      status: 'ran',
      evidenceDir: '/evidence/latest',
      scenarios: [{ name: 'Login', slug: 'login', route: '/login', status, durationMs: 7, steps: [], error: 'it broke' }],
    });

    expect(mockPrint).toHaveBeenCalled();
    const output = mockPrint.mock.calls.map(call => stripAnsi(String(call[0]))).join('\n');
    expect(output).toContain(`Login: ${word}`);
    expect(output).toContain('Error: it broke');
    expect(output).toContain('Evidence folder: /evidence/latest');
  });

  it('renders the skip reason in the UI verification block', () => {
    const mockPrint = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);

    new ReviewPresenter().displayReview(mockReview, { status: 'skipped', reason: 'no dev script' });

    expect(mockPrint).toHaveBeenCalled();
    const output = mockPrint.mock.calls.map(call => stripAnsi(String(call[0]))).join('\n');
    expect(output).toContain('UI verification');
    expect(output).toContain('Skipped: no dev script');
  });

  it('renders no UI verification block without a report', () => {
    const mockPrint = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);

    new ReviewPresenter().displayReview(mockReview);

    expect(mockPrint).toHaveBeenCalled();
    expect(mockPrint.mock.calls.map(call => stripAnsi(String(call[0]))).join('\n')).not.toContain('UI verification');
  });

  it('renders the risk and risk-adjusted severity on issues that carry a risk', () => {
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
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
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({ ...mockReview, approved: true });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('✔');
    expect(output).toContain('Approved');
  });

  it('renders red cross and warning for rejected reviews', () => {
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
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
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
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
    const palette = createAnsiPalette(true);
    jest.spyOn(colors, 'yellow').mockImplementation(value => palette.yellow(String(value)));
    jest.spyOn(colors, 'blue').mockImplementation(value => palette.blue(String(value)));
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({ ...mockReview, issues: [{ ...issue, message: 'Row', file: 'src/a.ts', line: 1 }] });

    const row = consoleLogSpy.mock.calls.flat().map(String).find(line => line.includes('Row'));
    expect(row?.startsWith(expectedCode)).toBe(true);
  });

  it('labels an unverified warning at risk 0.5 as blocking', () => {
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({
      ...mockReview,
      issues: [{ severity: 'warning', risk: 0.5, unverified: true, message: 'Unproven', file: 'src/a.ts', line: 1 }],
    });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('[warning → info (unverified, risk 0.5, blocking)] Unproven');
  });

  it('colours a blocking unverified warning as a warning, not as info', () => {
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
    const palette = createAnsiPalette(true);
    jest.spyOn(colors, 'yellow').mockImplementation(value => palette.yellow(String(value)));
    jest.spyOn(colors, 'blue').mockImplementation(value => palette.blue(String(value)));
    const row = '  [warning → info (unverified, risk 0.5, blocking)] Unproven';
    const warningRow = palette.yellow(row);
    const infoRow = palette.blue(row);
    const presenter = new ReviewPresenter();

    presenter.displayReview({
      ...mockReview,
      issues: [{ severity: 'warning', risk: 0.5, unverified: true, message: 'Unproven', file: 'src/a.ts', line: 1 }],
    });

    const output = consoleLogSpy.mock.calls.flat().map(String);
    expect(output).toContain(warningRow);
    expect(output).not.toContain(infoRow);
  });

  it('renders "No issues found" when issues array is empty', () => {
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({ ...mockReview, issues: [] });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('No issues found');
  });

  it('renders "No suggestions" when suggestions array is empty', () => {
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
    const presenter = new ReviewPresenter();

    presenter.displayReview({ ...mockReview, suggestions: [] });

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('No suggestions');
  });

  it('renders an Evidence line for an issue carrying citations', () => {
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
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
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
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
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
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
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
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
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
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
    const consoleLogSpy = jest.spyOn(ConsolaService.prototype, 'print').mockImplementation(() => undefined);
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

describe('ReviewPresenter output integration', () => {
  const timestamp = '2026-12-05T12:34:56.000Z';
  let mockOutput: jest.SpyInstance;
  let mockError: jest.SpyInstance;
  let mockExists: jest.SpyInstance;
  let mockAppend: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date(timestamp));
    mockOutput = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mockError = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    jest.spyOn(console, 'log').mockImplementation(message => {
      process.stdout.write(String(message) + '\n');
    });
    mockExists = jest.spyOn(require('fs'), 'existsSync').mockReturnValue(true);
    mockAppend = jest.spyOn(require('fs'), 'appendFileSync').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const makePresenter = async (forceColor: boolean): Promise<ReviewPresenter> => {
    const previousNoColor = process.env.NO_COLOR;
    const previousForceColor = process.env.FORCE_COLOR;
    if (forceColor) {
      delete process.env.NO_COLOR;
      process.env.FORCE_COLOR = '1';
    } else {
      process.env.NO_COLOR = '1';
      delete process.env.FORCE_COLOR;
    }
    let Presenter = ReviewPresenter;
    let Service = ConsolaService;
    try {
      jest.isolateModules(() => {
        Presenter = require('./review-presenter.service').ReviewPresenter;
        Service = require('./consola.service').ConsolaService;
      });
    } finally {
      if (previousNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = previousNoColor;
      if (previousForceColor === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = previousForceColor;
    }
    const module = await Test.createTestingModule({ providers: [Presenter, Service] }).compile();
    mockOutput.mockClear();
    mockError.mockClear();
    mockExists.mockClear();
    mockAppend.mockClear();
    return module.get(Presenter);
  };

  it.each([false, true])('preserves review bytes and logs with forced color %s', async forceColor => {
    const presenter = await makePresenter(forceColor);
    const palette = createAnsiPalette(forceColor);
    const review = {
      ...mockReview,
      summary: 'First\nSecond',
      issues: [{
        severity: 'warning' as const,
        message: 'Missing null check',
        evidence: [{ file: 'src/repository.ts', line: 88, note: 'find() returns undefined' }],
      }],
    };
    presenter.displayReview(review);
    const trace = (section: string): string => [
      palette.gray('  Execution mode: standard'),
      palette.gray('  Provenance: unavailable (no concrete code-path trace could be inferred from the diff)'),
      palette.gray('  Trace unavailable: no concrete code-path trace could be inferred for the ' + section + ' section.'),
      palette.gray('  (no structured ' + section + ' was returned)'),
    ].join('\n');
    const chunks = [
      palette.bold('Summary:'), palette.bold(palette.cyan('  First\nSecond')), palette.bold('\nIssues Found:'),
      palette.yellow('  [warning] Missing null check'),
      palette.gray('    Evidence: src/repository.ts:88 — find() returns undefined'),
      palette.bold('\nCall Stack:'), trace('call stack'), palette.bold('\nState Transition:'), trace('state transition'),
      palette.green('\n✔ No suggestions'), palette.bold('\nApproval Status:') + ' ' + palette.green('✔ Approved'), '',
    ];
    const lines = chunks.flatMap(chunk => stripAnsi(chunk).split('\n'));
    const directory = getWfLogDir();
    expect(mockOutput.mock.calls.map(call => call[0])).toEqual(chunks.map(chunk => chunk + '\n'));
    expect(mockError.mock.calls).toEqual([]);
    expect(mockExists.mock.calls).toEqual(lines.map(() => [directory]));
    expect(mockAppend.mock.calls).toEqual(lines.map(line => [
      path.join(directory, 'agent-2026-12-05.log'), `${timestamp} [INFO] [presenter] ${line}\n`,
    ]));
    expect(Date.now()).toBe(Date.parse(timestamp));
  });

  it('preserves the bytes for an empty review', async () => {
    const presenter = await makePresenter(false);
    presenter.displayReview(mockReview);
    const trace = (section: string): string => [
      '  Execution mode: standard',
      '  Provenance: unavailable (no concrete code-path trace could be inferred from the diff)',
      '  Trace unavailable: no concrete code-path trace could be inferred for the ' + section + ' section.',
      '  (no structured ' + section + ' was returned)',
    ].join('\n');
    const chunks = [
      'Summary:', '  All looks good', '\n✔ No issues found', '\nCall Stack:', trace('call stack'),
      '\nState Transition:', trace('state transition'), '\n✔ No suggestions', '\nApproval Status: ✔ Approved', '',
    ];
    const lines = chunks.flatMap(chunk => chunk.split('\n'));
    const directory = getWfLogDir();
    expect(mockOutput.mock.calls.map(call => call[0])).toEqual(chunks.map(chunk => chunk + '\n'));
    expect(mockError.mock.calls).toEqual([]);
    expect(mockExists.mock.calls).toEqual(lines.map(() => [directory]));
    expect(mockAppend.mock.calls).toEqual(lines.map(line => [
      path.join(directory, 'agent-2026-12-05.log'), `${timestamp} [INFO] [presenter] ${line}\n`,
    ]));
  });
});
