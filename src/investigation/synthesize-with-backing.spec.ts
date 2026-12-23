import { appendToLogFile } from '../common/logger/log-file-writer';
import { createTempDir } from '../common/testing/temp-dir';
import { InvestigationBlockedError, type BackableFinding, type InvestigationReport } from './investigation.types';
import { synthesizeWithBacking } from './synthesize-with-backing';

jest.mock('../common/logger/log-file-writer', () => ({ appendToLogFile: jest.fn() }));

type Artifact = { findings: BackableFinding[] };

const mockAppendToLogFile = jest.mocked(appendToLogFile);
const reports: InvestigationReport[] = [
  { id: 'R1', claimId: 'C1', verdict: 'confirmed', summary: 's', evidence: [] },
];
const backed: Artifact = { findings: [{ description: 'ok', evidence: [{ file: 'x', line: 1, note: '[R1]' }] }] };
const unbacked: Artifact = { findings: [{ description: 'bad' }] };

describe('synthesizeWithBacking', () => {
  const repoDir = createTempDir('synthesize-with-backing');

  const run = (attempt: jest.Mock, maxAttempts = 2) =>
    synthesizeWithBacking<Artifact>({
      attempt,
      findings: artifact => artifact.findings,
      reports,
      repoDir,
      logContext: 'ctx',
      maxAttempts,
      stage: 'plan',
    });

  afterEach(() => {
    jest.restoreAllMocks();
    mockAppendToLogFile.mockClear();
  });

  it('returns a backed first artifact after one attempt with no feedback', async () => {
    const attempt = jest.fn().mockResolvedValue(backed);
    await expect(run(attempt)).resolves.toBe(backed);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(attempt).toHaveBeenCalledWith([]);
    expect(mockAppendToLogFile.mock.calls[0]).toEqual([
      'INFO',
      'investigation.backing.check unbacked=0 attempt=1',
      'ctx',
    ]);
  });

  it('retries with the violation messages and returns the second artifact', async () => {
    const attempt = jest.fn().mockResolvedValueOnce(unbacked).mockResolvedValueOnce(backed);
    await expect(run(attempt)).resolves.toBe(backed);
    expect(attempt.mock.calls[1][0]).toEqual([expect.stringContaining('finding 1: bad')]);
    expect(mockAppendToLogFile.mock.calls.map(call => call[1])).toEqual([
      'investigation.backing.check unbacked=1 attempt=1',
      'investigation.backing.check unbacked=0 attempt=2',
    ]);
  });

  it('throws InvestigationBlockedError when still unbacked on the last attempt', async () => {
    const attempt = jest.fn().mockResolvedValue(unbacked);
    const error = await run(attempt).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InvestigationBlockedError);
    expect((error as Error).message).toMatch(/^Blocked: 1 finding\(s\) not backed by an investigation report:/);
    expect(attempt).toHaveBeenCalledTimes(2);
    const blocked = mockAppendToLogFile.mock.calls.find(call => call[1].startsWith('investigation.blocked'));
    expect(blocked).toEqual(['ERROR', 'investigation.blocked stage=plan unbacked=finding 1', 'ctx']);
  });

  it('propagates errors from attempt', async () => {
    const attempt = jest.fn().mockRejectedValue(new Error('model down'));
    await expect(run(attempt)).rejects.toThrow('model down');
  });
});
