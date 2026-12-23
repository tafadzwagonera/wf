import * as fs from 'node:fs';
import * as path from 'node:path';

import { appendToLogFile } from '../common/logger/log-file-writer';
import { createTempDir } from '../common/testing/temp-dir';
import type { InvestigationReport } from './investigation.types';
import { verifyReportEvidence } from './verify-report-evidence';

jest.mock('../common/logger/log-file-writer', () => ({ appendToLogFile: jest.fn() }));

const mockAppendToLogFile = jest.mocked(appendToLogFile);
const logContext = 'plan-ctx';

const createReport = (evidence: InvestigationReport['evidence']): InvestigationReport => ({
  id: 'R1',
  claimId: 'C1',
  verdict: 'confirmed',
  summary: 'summary',
  evidence,
});

describe('verifyReportEvidence', () => {
  let repoDir: string;

  beforeAll(() => {
    repoDir = createTempDir('verify-report-evidence');
    const lines = Array.from({ length: 30 }, (_, index) => `line number ${index + 1}`);
    fs.writeFileSync(path.join(repoDir, 'a.ts'), lines.join('\n'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    mockAppendToLogFile.mockClear();
  });

  it('keeps a quote found near the cited line and corrects its line', () => {
    const input = [createReport([{ file: 'a.ts', line: 10, quote: 'line number 15' }])];
    const [result] = verifyReportEvidence({ reports: input, repoDir, logContext });
    expect(result.evidence).toEqual([{ file: 'a.ts', line: 15, quote: 'line number 15' }]);
    expect(mockAppendToLogFile).not.toHaveBeenCalled();
  });

  it('keeps id, claim, verdict and summary and does not mutate the input', () => {
    const input = [createReport([{ file: 'a.ts', line: 10, quote: 'line number 15' }])];
    const snapshot = structuredClone(input);
    const [result] = verifyReportEvidence({ reports: input, repoDir, logContext });
    expect(result).toMatchObject({ id: 'R1', claimId: 'C1', verdict: 'confirmed', summary: 'summary' });
    expect(result).not.toBe(input[0]);
    expect(input).toEqual(snapshot);
  });

  it('filters out evidence whose quote is absent and logs it', () => {
    const input = [createReport([{ file: 'a.ts', line: 10, quote: 'not in file' }])];
    const [result] = verifyReportEvidence({ reports: input, repoDir, logContext });
    expect(result.evidence).toEqual([]);
    expect(mockAppendToLogFile).toHaveBeenCalledTimes(1);
    const [level, message, context] = mockAppendToLogFile.mock.calls[0];
    expect(level).toBe('WARN');
    expect(message).toMatch(/^investigation\.evidence\.dropped /);
    expect(message).toContain('report=R1');
    expect(message).toContain('file=a.ts');
    expect(context).toBe(logContext);
  });

  it('filters out evidence for a missing file and logs once per dropped entry', () => {
    const input = [
      createReport([
        { file: 'missing.ts', line: 1, quote: 'x' },
        { file: 'a.ts', line: 1, quote: 'line number 1' },
        { file: 'also-missing.ts', line: 2, quote: 'y' },
      ]),
    ];
    const [result] = verifyReportEvidence({ reports: input, repoDir, logContext });
    expect(result.evidence).toEqual([{ file: 'a.ts', line: 1, quote: 'line number 1' }]);
    expect(mockAppendToLogFile).toHaveBeenCalledTimes(2);
    expect(mockAppendToLogFile.mock.calls[0][1]).toContain('file=missing.ts');
    expect(mockAppendToLogFile.mock.calls[1][1]).toContain('file=also-missing.ts');
  });
});
