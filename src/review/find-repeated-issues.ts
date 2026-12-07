import type { CodeIssue } from '../common/types/review.schema';

const normaliseMessage = (message: string): string => message.toLowerCase().split(/\s+/).filter(Boolean).join(' ');

const toMatchKey = (issue: CodeIssue): string | undefined => {
  if (!issue.file) return undefined;
  const detail = issue.quote ? `quote:${issue.quote}` : `message:${normaliseMessage(issue.message)}`;
  return `${issue.file}\n${detail}`;
};

export const findRepeatedIssues = (
  { previous, current }: { previous: CodeIssue[]; current: CodeIssue[] }
): CodeIssue[] => {
  const previousKeys = new Set(previous.map(toMatchKey).filter(Boolean));
  return current.filter(issue => {
    const key = toMatchKey(issue);
    return key !== undefined && previousKeys.has(key);
  });
};
