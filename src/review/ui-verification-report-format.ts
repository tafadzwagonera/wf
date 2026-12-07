import type { UiProbeScenarioResult, UiVerificationReport } from '../common/types/ui-probe.schema';

const statusWords: Record<UiProbeScenarioResult['status'], string> = {
  passed: 'Passed',
  failed: 'Failed',
  timeout: 'Timed out',
  error: 'Error',
};

const formatFailureLines = (scenario: UiProbeScenarioResult): string[] => {
  const failedStep = scenario.steps.find(step => step.status === 'failed');
  if (failedStep) return [`  Failed step: ${failedStep.action}: ${failedStep.error ?? 'no error reported'}`];
  return scenario.error ? [`  Error: ${scenario.error}`] : [];
};

const formatScenarioLines = (scenario: UiProbeScenarioResult): string[] => [
  `- ${scenario.name}: ${statusWords[scenario.status]}`,
  ...(scenario.status === 'passed' ? [] : formatFailureLines(scenario)),
];

export const formatUiVerificationLines = (report: UiVerificationReport): string[] => {
  if (report.status === 'skipped') return ['UI verification', `Skipped: ${report.reason}`];
  return ['UI verification', `Evidence folder: ${report.evidenceDir}`, ...report.scenarios.flatMap(formatScenarioLines)];
};
