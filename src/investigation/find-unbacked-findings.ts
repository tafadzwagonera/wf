import { buildRepoFileReader } from '../common/utils/build-repo-file-reader';
import { memoise, verifyCitation, type ReadFileLines } from '../common/utils/verify-review-evidence';
import type { BackableFinding, BackingViolation, InvestigationReport } from './investigation.types';

const exemptPrefixes = ['[plan-quality]', 'Unverified assumption:'];
const markerPattern = /\[R(\d+)\]/g;

const citesBackingReport = (finding: BackableFinding, reports: InvestigationReport[]): boolean => {
  const backingIds = new Set(reports.filter(report => report.verdict !== 'refuted').map(report => report.id));
  return (finding.evidence ?? []).some(entry =>
    [...(entry.note ?? '').matchAll(markerPattern)].some(match => backingIds.has(`R${match[1]}`))
  );
};

const hasVerifiableQuote = (finding: BackableFinding, readLines: ReadFileLines): boolean =>
  (finding.evidence ?? []).some(entry => verifyCitation(entry, readLines).status === 'verified');

const isBacked = (finding: BackableFinding, reports: InvestigationReport[], readLines: ReadFileLines): boolean =>
  exemptPrefixes.some(prefix => finding.description.startsWith(prefix))
  || citesBackingReport(finding, reports)
  || hasVerifiableQuote(finding, readLines);

const toViolation = (finding: BackableFinding, index: number): BackingViolation => ({
  ruleId: 'report-backing',
  message: `finding ${index + 1}: ${finding.description} is not backed by an investigation report or a verifiable quote`,
});

export const findUnbackedFindings = (params: {
  findings: BackableFinding[];
  reports: InvestigationReport[];
  repoDir: string;
}): BackingViolation[] => {
  const readLines = memoise(buildRepoFileReader(params.repoDir));
  return params.findings.flatMap((finding, index) =>
    isBacked(finding, params.reports, readLines) ? [] : [toViolation(finding, index)]
  );
};
