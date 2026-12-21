import { appendToLogFile } from '../../../common/logger/log-file-writer';
import type { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import { runStyleCheck } from '../../../common/style-check/style-check-runner';
import type { VerificationOutcome } from '../../../common/types/agent.schema';
import { appendStyleCheckAfterPolicy } from './style-check-verification';

jest.mock('../../../common/style-check/style-check-runner');
jest.mock('../../../common/logger/log-file-writer');

const mockRunStyleCheck = runStyleCheck as jest.MockedFunction<typeof runStyleCheck>;
const mockAppendToLogFile = appendToLogFile as jest.MockedFunction<typeof appendToLogFile>;

const createMockOutcome = (overrides: Partial<VerificationOutcome> = {}): VerificationOutcome => ({
  id: 'lint', command: 'yarn lint', policy: 'enforced', status: 'passed', ...overrides,
});

describe('style check after policy steps', () => {
  const styleOutcome = createMockOutcome({ id: 'wf-style', command: 'wf style check' });
  const skippedMessage = [
    '  Style check skipped: a verification step failed or was interrupted',
    '(it runs once every step passes)',
  ].join(' ');
  const mockPresenter = { progress: jest.fn() };
  const presenter = mockPresenter as unknown as CliPresenter;

  beforeEach(() => {
    mockRunStyleCheck.mockResolvedValue(styleOutcome);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  describe('when a policy step failed', () => {
    it('returns the outcomes unchanged and explains the skip in the log and terminal', async () => {
      const outcomes = [createMockOutcome({ status: 'failed' })];
      const result = await appendStyleCheckAfterPolicy({
        outcomes, repoDir: '/repo', config: { enabled: true }, presenter,
      });
      expect(result).toEqual(outcomes);
      expect(mockRunStyleCheck.mock.calls).toHaveLength(0);
      expect(mockAppendToLogFile.mock.calls).toHaveLength(1);
      expect(mockAppendToLogFile.mock.calls[0]).toEqual(['INFO', 'style-check.skipped reason=policy-failed', 'style-check']);
      expect(mockPresenter.progress.mock.calls).toHaveLength(1);
      expect(mockPresenter.progress.mock.calls[0][0]).toBe(skippedMessage);
    });
  });

  describe('when an enforced step was interrupted', () => {
    it('reports a skipped style check when an enforced step was interrupted', async () => {
      const outcomes = [createMockOutcome({ status: 'interrupted' })];
      const result = await appendStyleCheckAfterPolicy({
        outcomes, repoDir: '/repo', config: { enabled: true }, presenter,
      });
      expect(result).toEqual(outcomes);
      expect(mockRunStyleCheck.mock.calls).toHaveLength(0);
      expect(mockAppendToLogFile.mock.calls).toHaveLength(1);
      expect(mockAppendToLogFile.mock.calls[0]).toEqual(['INFO', 'style-check.skipped reason=policy-failed', 'style-check']);
      expect(mockPresenter.progress.mock.calls).toHaveLength(1);
      expect(mockPresenter.progress.mock.calls[0][0]).toBe(skippedMessage);
    });
  });

  describe('when every policy step passed', () => {
    it('runs the style check with the repo directory, config and presenter and appends its outcome', async () => {
      const config = { enabled: true, maxFunctionLines: 30 };
      const outcomes = [createMockOutcome()];
      const result = await appendStyleCheckAfterPolicy({ outcomes, repoDir: '/repo', config, presenter });
      expect(mockRunStyleCheck.mock.calls).toHaveLength(1);
      expect(mockRunStyleCheck.mock.calls[0][0]).toEqual({ repoDir: '/repo', config, presenter });
      expect(result.at(-1)).toEqual(styleOutcome);
      expect(mockAppendToLogFile.mock.calls).toHaveLength(0);
    });
  });

  describe('when the style check is not enabled', () => {
    it.each([
      ['unset', undefined],
      ['set without enabled', { maxFunctionLines: 30 }],
      ['disabled', { enabled: false }],
    ])('neither runs nor logs a skip when the config is %s', async (_label, config) => {
      const outcomes = [createMockOutcome()];
      const result = await appendStyleCheckAfterPolicy({ outcomes, repoDir: '/repo', config, presenter });
      expect(result).toEqual(outcomes);
      expect(mockRunStyleCheck.mock.calls).toHaveLength(0);
      expect(mockAppendToLogFile.mock.calls).toHaveLength(0);
    });
  });
});
