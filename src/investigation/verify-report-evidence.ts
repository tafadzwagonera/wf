import { appendToLogFile } from '../common/logger/log-file-writer';
import { buildRepoFileReader } from '../common/utils/build-repo-file-reader';
import { memoise, verifyCitation, type ReadFileLines } from '../common/utils/verify-review-evidence';
import type { InvestigationReport, ReportEvidence } from './investigation.types';

const verifyEntry = (
  report: InvestigationReport,
  entry: ReportEvidence,
  options: { readLines: ReadFileLines; logContext: string },
): ReportEvidence[] => {
  const outcome = verifyCitation(entry, options.readLines);
  if (outcome.status === 'verified') return [{ ...entry, line: outcome.citation.line }];
  const detail = `report=${report.id} file=${entry.file} line=${entry.line}`;
  appendToLogFile('WARN', `investigation.evidence.dropped ${detail}`, options.logContext);
  return [];
};

export const verifyReportEvidence = ({
  reports,
  repoDir,
  logContext,
}: {
  reports: InvestigationReport[];
  repoDir: string;
  logContext: string;
}): InvestigationReport[] => {
  const readLines = memoise(buildRepoFileReader(repoDir));
  return reports.map(report => ({
    ...report,
    evidence: report.evidence.flatMap(entry => verifyEntry(report, entry, { readLines, logContext })),
  }));
};
