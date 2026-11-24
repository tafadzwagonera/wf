import type { CodeIssue, CodeReview, EvidenceCitation } from '../common/types/review.schema';

const EVIDENCE_LINE_WINDOW = 10;

export type ReadFileLines = (file: string) => string[] | undefined;

export type VerifiedReviewEvidence = { review: CodeReview; droppedCount: number };

const offsetsNearestFirst = Array.from(
  { length: EVIDENCE_LINE_WINDOW * 2 + 1 },
  (_, index) => Math.ceil(index / 2) * (index % 2 === 0 ? 1 : -1),
);

const collapseWhitespace = (text: string): string => text.replaceAll(/\s+/g, ' ').trim();

const findQuotedLine = (lines: string[], citedLine: number, quote: string): number | undefined => {
  const wanted = collapseWhitespace(quote);
  if (!wanted) return undefined;
  return offsetsNearestFirst
    .map(offset => citedLine + offset)
    .find(line => line >= 1 && line <= lines.length && collapseWhitespace(lines[line - 1]).includes(wanted));
};

const verifyCitation = (citation: EvidenceCitation, readLines: ReadFileLines): EvidenceCitation | undefined => {
  const lines = readLines(citation.file);
  if (!lines || citation.quote === undefined) return undefined;
  const line = findQuotedLine(lines, citation.line, citation.quote);
  return line === undefined ? undefined : { ...citation, line };
};

type VerifiedPart<T> = { value: T; droppedCount: number };

const verifyIssueEvidence = (issue: CodeIssue, readLines: ReadFileLines): VerifiedPart<CodeIssue['evidence']> => {
  if (!issue.evidence?.length) return { value: issue.evidence, droppedCount: 0 };
  const verified = issue.evidence
    .map(citation => verifyCitation(citation, readLines))
    .filter((citation): citation is EvidenceCitation => citation !== undefined);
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

const verifyIssue = (issue: CodeIssue, readLines: ReadFileLines): { issue: CodeIssue; droppedCount: number } => {
  const evidence = verifyIssueEvidence(issue, readLines);
  const { droppedCount: lineDroppedCount, ...position } = verifyIssueLine(issue, readLines);
  return {
    issue: { ...issue, ...position, evidence: evidence.value },
    droppedCount: evidence.droppedCount + lineDroppedCount,
  };
};

const memoise = (readLines: ReadFileLines): ReadFileLines => {
  const cache = new Map<string, string[] | undefined>();
  return file => {
    if (!cache.has(file)) cache.set(file, readLines(file));
    return cache.get(file);
  };
};

/**
 * Keep only issue evidence and issue lines whose quoted text is really on the cited line (or within a few lines).
 *
 * @param review - Parsed review whose issues may carry evidence citations
 * @param readFileLines - Returns a file's lines, or undefined when the file cannot be read
 * @returns Review with verified citations and issue lines (corrected to the quoted text) and the number dropped
 */
export const verifyReviewEvidence = (review: CodeReview, readFileLines: ReadFileLines): VerifiedReviewEvidence => {
  const readLines = memoise(readFileLines);
  const results = review.issues.map(issue => verifyIssue(issue, readLines));
  return {
    review: { ...review, issues: results.map(result => result.issue) },
    droppedCount: results.reduce((total, result) => total + result.droppedCount, 0),
  };
};
