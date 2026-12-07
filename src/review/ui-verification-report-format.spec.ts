import type { UiProbeScenarioResult, UiVerificationReport } from '../common/types/ui-probe.schema';
import { formatUiVerificationLines } from './ui-verification-report-format';

const createMockScenario = (overrides: Partial<UiProbeScenarioResult>): UiProbeScenarioResult => ({
  name: 'Login form', slug: 'login-form', route: '/login', status: 'passed', durationMs: 10, steps: [], ...overrides,
});

const createRanReport = (...scenarios: UiProbeScenarioResult[]): UiVerificationReport => ({
  status: 'ran', evidenceDir: '/evidence/latest', scenarios,
});

describe('formatUiVerificationLines', () => {
  it('lists a passed scenario with the evidence folder', () => {
    expect(formatUiVerificationLines(createRanReport(createMockScenario({})))).toEqual([
      'UI verification',
      'Evidence folder: /evidence/latest',
      '- Login form: Passed',
    ]);
  });

  it('shows the first failed step action and its error', () => {
    const scenario = createMockScenario({
      status: 'failed',
      steps: [
        { index: 0, action: 'goto', status: 'passed' },
        { index: 1, action: 'click', status: 'failed', error: 'button not found' },
        { index: 2, action: 'fill', status: 'failed', error: 'later error' },
      ],
    });

    expect(formatUiVerificationLines(createRanReport(scenario))).toEqual([
      'UI verification',
      'Evidence folder: /evidence/latest',
      '- Login form: Failed',
      '  Failed step: click: button not found',
    ]);
  });

  it.each([
    ['timeout', 'Timed out', 'took too long'],
    ['error', 'Error', 'driver crashed'],
  ] as const)('shows the scenario error for a %s scenario', (status, word, error) => {
    expect(formatUiVerificationLines(createRanReport(createMockScenario({ status, error })))).toEqual([
      'UI verification',
      'Evidence folder: /evidence/latest',
      `- Login form: ${word}`,
      `  Error: ${error}`,
    ]);
  });

  it('shows the skip reason', () => {
    expect(formatUiVerificationLines({ status: 'skipped', reason: 'no dev script' })).toEqual([
      'UI verification',
      'Skipped: no dev script',
    ]);
  });
});
