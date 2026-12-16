import type { CodeIssue, CodeReview, CodeIssueSeverity, EvidenceCitation, IssueEntryPointTrace, ConcreteTrigger } from '../common/types/review.schema';
import { isDocumentationIssue } from '../common/utils/risk-adjusted-severity';

const EVIDENCE_LINE_WINDOW = 10;

export type ReadFileLines = (file: string) => string[] | undefined;

export type VerifiedReviewEvidence = {
  review: CodeReview;
  droppedCount: number;
  unverifiedIssueIndexes: number[];
  evidenceDemotions: Array<{ index: number; demoteTo: CodeIssueSeverity }>;
};

const offsetsNearestFirst = Array.from(
  { length: EVIDENCE_LINE_WINDOW * 2 + 1 },
  (_, index) => Math.ceil(index / 2) * (index % 2 === 0 ? 1 : -1),
);

const collapseWhitespace = (text: string): string => text.replaceAll(/\s+/g, ' ').trim();

export const findQuotedLine = (lines: string[], citedLine: number, quote: string): number | undefined => {
  const wanted = collapseWhitespace(quote);
  if (!wanted) return undefined;
  return offsetsNearestFirst
    .map(offset => citedLine + offset)
    .find(line => line >= 1 && line <= lines.length && collapseWhitespace(lines[line - 1]).includes(wanted));
};

type CitationOutcome = { status: 'verified'; citation: EvidenceCitation } | { status: 'dropped' };

export const verifyCitation = (citation: EvidenceCitation, readLines: ReadFileLines): CitationOutcome => {
  const lines = readLines(citation.file);
  if (!lines || citation.quote === undefined) return { status: 'dropped' };
  const line = findQuotedLine(lines, citation.line, citation.quote);
  return line === undefined ? { status: 'dropped' } : { status: 'verified', citation: { ...citation, line } };
};

type VerifiedPart<T> = { value: T; droppedCount: number };

const verifyIssueEvidence = (issue: CodeIssue, readLines: ReadFileLines): VerifiedPart<CodeIssue['evidence']> => {
  if (!issue.evidence?.length) return { value: issue.evidence, droppedCount: 0 };
  const verified = issue.evidence.flatMap(citation => {
    const outcome = verifyCitation(citation, readLines);
    return outcome.status === 'verified' ? [outcome.citation] : [];
  });
  return {
    value: verified.length > 0 ? verified : undefined,
    droppedCount: issue.evidence.length - verified.length,
  };
};

type VerifiedLine = Pick<CodeIssue, 'line' | 'endLine'> & { droppedCount: number };

const verifyIssueLine = (issue: CodeIssue, readLines: ReadFileLines): VerifiedLine => {
  const lines = issue.file ? readLines(issue.file) : undefined;
  const unchanged = { line: issue.line, endLine: issue.endLine, droppedCount: 0 };
  if (!lines || !issue.quote || issue.line == null) return unchanged;
  const line = findQuotedLine(lines, issue.line, issue.quote);
  if (line === undefined) return { line: undefined, endLine: undefined, droppedCount: 1 };
  const endLine = issue.endLine == null ? undefined : Math.max(line, issue.endLine + line - issue.line);
  return { line, endLine, droppedCount: 0 };
};

const citesDeletedFile = (issue: CodeIssue, deletedFiles: ReadonlySet<string>): boolean =>
  issue.evidence?.some(citation => deletedFiles.has(citation.file)) ?? false;

const isUnverified = (
  issue: CodeIssue,
  verifiedEvidence: CodeIssue['evidence'],
  deletedFiles: ReadonlySet<string>,
): boolean =>
  !isDocumentationIssue(issue)
  && (issue.severity === 'warning' || issue.severity === 'error')
  && !verifiedEvidence?.length
  && !citesDeletedFile(issue, deletedFiles);

const resolveTierDemotion = (params: {
  issue: CodeIssue;
  verifiedIssue: CodeIssue;
  readLines: ReadFileLines;
  deletedFiles: ReadonlySet<string>;
}): CodeIssueSeverity | undefined =>
  citesDeletedFile(params.issue, params.deletedFiles)
    ? undefined
    : checkGraduatedEvidence(params.verifiedIssue, params.readLines).demoteTo;

const verifyIssue = (
  issue: CodeIssue,
  readLines: ReadFileLines,
  deletedFiles: ReadonlySet<string>,
): { issue: CodeIssue; droppedCount: number; unverified: boolean; demotion?: CodeIssueSeverity } => {
  const evidence = verifyIssueEvidence(issue, readLines);
  const { droppedCount: lineDroppedCount, ...position } = verifyIssueLine(issue, readLines);
  const verifiedIssue = { ...issue, ...position, evidence: evidence.value };
  return {
    issue: verifiedIssue,
    droppedCount: evidence.droppedCount + lineDroppedCount,
    unverified: isUnverified(issue, evidence.value, deletedFiles),
    demotion: resolveTierDemotion({ issue, verifiedIssue, readLines, deletedFiles }),
  };
};

const allCitationsVerified = (citations: EvidenceCitation[] | undefined, readLines: ReadFileLines): boolean =>
  !!citations?.length && citations.every(citation => verifyCitation(citation, readLines).status === 'verified');

export const verifyEntryPointTrace = (
  trace: IssueEntryPointTrace,
  readLines: ReadFileLines,
): { verified: boolean } => ({ verified: allCitationsVerified(trace.steps, readLines) });

export const verifyConcreteTrigger = (trigger: ConcreteTrigger, readLines: ReadFileLines): { verified: boolean } => ({
  verified: allCitationsVerified(trigger.triggerPath, readLines),
});

const hasVerifiedTrace = (issue: CodeIssue, readLines: ReadFileLines): boolean =>
  !!issue.entryPointTrace && verifyEntryPointTrace(issue.entryPointTrace, readLines).verified;

const hasVerifiedTrigger = (issue: CodeIssue, readLines: ReadFileLines): boolean =>
  !!issue.concreteTrigger && verifyConcreteTrigger(issue.concreteTrigger, readLines).verified;

const checkWarningEvidence = (issue: CodeIssue, readLines: ReadFileLines): { demoteTo?: CodeIssueSeverity } =>
  hasVerifiedTrace(issue, readLines) ? {} : { demoteTo: 'info' };

const checkErrorEvidence = (issue: CodeIssue, readLines: ReadFileLines): { demoteTo?: CodeIssueSeverity } => {
  if (!hasVerifiedTrace(issue, readLines)) return { demoteTo: 'info' };
  return hasVerifiedTrigger(issue, readLines) ? {} : { demoteTo: 'warning' };
};

export const checkGraduatedEvidence = (
  issue: CodeIssue,
  readLines: ReadFileLines,
): { demoteTo?: CodeIssueSeverity } => {
  if (isDocumentationIssue(issue)) return {};
  switch (issue.severity) {
    case 'warning': return checkWarningEvidence(issue, readLines);
    case 'error': return checkErrorEvidence(issue, readLines);
    default: return {};
  }
};

export const memoise = (readLines: ReadFileLines): ReadFileLines => {
  const cache = new Map<string, string[] | undefined>();
  return file => {
    if (!cache.has(file)) cache.set(file, readLines(file));
    return cache.get(file);
  };
};

const buildVerifiedResult = (
  review: CodeReview,
  results: ReturnType<typeof verifyIssue>[],
): VerifiedReviewEvidence => ({
  review: { ...review, issues: results.map(result => result.issue) },
  droppedCount: results.reduce((total, result) => total + result.droppedCount, 0),
  unverifiedIssueIndexes: results.flatMap((result, index) => (result.unverified ? [index] : [])),
  evidenceDemotions: results.flatMap((result, index) =>
    (result.demotion ? [{ index, demoteTo: result.demotion }] : [])
  ),
});

/**
 * Keep only issue evidence and issue lines whose quoted text is really on the cited line (or within a few lines).
 *
 * @param review - Parsed review whose issues may carry evidence citations
 * @param readFileLines - Returns a file's lines, or undefined when the file cannot be read
 * @param deletedFiles - Files the reviewed diff deletes; citations into deleted files exempt issues from demotion
 * @returns Review with verified citations and lines (corrected to quoted text), dropped count,
 * unverified warning/error indexes without verified citations, and evidence demotions for issues
 * lacking their severity tier's proof
 */
export const verifyReviewEvidence = (
  review: CodeReview,
  readFileLines: ReadFileLines,
  deletedFiles: ReadonlySet<string>,
): VerifiedReviewEvidence => {
  const readLines = memoise(readFileLines);
  const results = review.issues.map(issue => verifyIssue(issue, readLines, deletedFiles));
  return buildVerifiedResult(review, results);
};
