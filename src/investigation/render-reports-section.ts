import { MAX_REPORT_SUMMARY_CHARS } from './investigation.defaults';
import type { Claim, FixedInvestigatorId, InvestigationReport, ReportEvidence } from './investigation.types';

const fixedInvestigatorIds: readonly string[] = [
  'callers',
  'tests',
  'reuse',
  'earlier-rounds',
  'test-coverage',
] satisfies FixedInvestigatorId[];

export const REPORT_CONTRACT_LINE
  = "Cite each finding's evidence as [R<n>] in note (only reports that are not refuted), or give a verifiable "
    + 'file, line and exact quote. The evidence rules stated elsewhere in this prompt apply in full.';

const renderSubject = (claimId: string, claims: Claim[]): string => {
  const claim = claims.find(candidate => candidate.id === claimId);
  if (claim) return `claim: ${claim.statement}`;
  return fixedInvestigatorIds.includes(claimId) ? `fixed: ${claimId}` : `claim: ${claimId}`;
};

const renderEvidence = (evidence: ReportEvidence[]): string[] =>
  evidence.length > 0 ? [evidence.map(entry => `${entry.file}:${entry.line} "${entry.quote}"`).join(', ')] : [];

const renderReport = (report: InvestigationReport, claims: Claim[]): string[] => [
  [`[${report.id}] ${report.verdict}`, renderSubject(report.claimId, claims), ...renderEvidence(report.evidence)]
    .join(' | '),
  report.summary.slice(0, MAX_REPORT_SUMMARY_CHARS),
];

export const renderReportsSection = ({
  reports,
  claims,
}: {
  reports: InvestigationReport[];
  claims: Claim[];
}): string => [...reports.flatMap(report => renderReport(report, claims)), REPORT_CONTRACT_LINE].join('\n');
