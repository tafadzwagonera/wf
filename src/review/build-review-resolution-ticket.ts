import * as path from 'node:path';
import type { PlanArtifact, ReviewArtifact, TicketArtifact } from '../common/types/agent.schema';
import type { FileEntry } from '../common/types/ai.schema';
import type { CodeIssue } from '../common/types/review.schema';
import { formatEvidenceCitation, formatIssueFileLocation, formatUiEvidenceCitation } from '../common/types/review.schema';
import { normalizeFileEntries } from '../integrations/ai/ai.service';
import { formatPlanRisk } from '../common/utils/plan-risk';
import { formatIssueSeverityLabel, resolveDisplayedSeverity } from './risk-adjusted-severity';

export type ReviewSeverityFilter = 'all' | 'errors-warnings';

interface ResolutionSections {
  reviewArtifact: ReviewArtifact;
  issues: CodeIssue[];
  severityFilter: ReviewSeverityFilter;
  originalPlan?: PlanArtifact;
  repoName: string;
}

export const filterReviewIssues = (issues: CodeIssue[], filter: ReviewSeverityFilter): CodeIssue[] =>
  filter === 'all' ? issues : issues.filter(issue => resolveDisplayedSeverity(issue) !== 'info');

export const deriveReviewResolutionTicketKey = (reviewPath: string): string =>
  path.basename(reviewPath, path.extname(reviewPath));

const formatScope = (sections: ResolutionSections): string => {
  const total = sections.reviewArtifact.review.issues.length;
  return sections.severityFilter === 'all'
    ? 'all issues'
    : `errors and warnings only (${sections.issues.length} of ${total})`;
};

const buildHeaderSection = (ticketKey: string, sections: ResolutionSections): string => {
  const { review } = sections.reviewArtifact;
  const approval = review.approved ? 'Approved' : `Changes requested (${review.approvalReason ?? 'no reason given'})`;
  return [
    `# ${ticketKey}: Resolve code review findings`,
    `**Review artifact:** ${sections.reviewArtifact.path}`,
    `**Scope:** ${formatScope(sections)}`,
    `**Approval status:** ${approval}`,
  ].join('\n');
};

const formatIssueRow = (issue: CodeIssue): string => {
  const location = formatIssueFileLocation(issue);
  const head = `- [${formatIssueSeverityLabel(issue)}] ${issue.message}${location ? ` (${location})` : ''}`;
  const suggestion = issue.suggestion ? [`  - Suggestion: ${issue.suggestion}`] : [];
  const evidence = issue.evidence?.length
    ? [`  - Evidence: ${issue.evidence.map(formatEvidenceCitation).join('; ')}`]
    : [];
  const uiEvidence = issue.uiEvidence?.length
    ? [`  - UI evidence: ${issue.uiEvidence.map(formatUiEvidenceCitation).join('; ')}`]
    : [];
  return [head, ...suggestion, ...evidence, ...uiEvidence].join('\n');
};

const buildIssuesSection = (issues: CodeIssue[]): string =>
  ['## Issues To Resolve', ...issues.map(formatIssueRow)].join('\n');

const buildSuggestionsSection = (suggestions: string[]): string =>
  suggestions.length === 0 ? '' : ['## Reviewer Suggestions', ...suggestions.map(item => `- ${item}`)].join('\n');

const belongsToOtherRepo = (entry: FileEntry, otherRepos: string[]): boolean =>
  otherRepos.some(other => entry.filePath.startsWith(`${other}/`));

const buildPlanFilesSection = (plan: PlanArtifact['plan'], repoName: string): string[] => {
  const otherRepos = (plan.affectedRepositories ?? []).filter(name => name !== repoName);
  const files = normalizeFileEntries(plan.affectedFiles ?? []).filter(entry => !belongsToOtherRepo(entry, otherRepos));
  return files.length === 0 ? [] : ['### Files Affected', ...files.map(file => `- ${file.filePath} (${file.status})`)];
};

const buildPlanStepsSection = (plan: PlanArtifact['plan']): string[] => {
  const steps = plan.steps.map((step, index) =>
    `${index + 1}. ${step.description}${step.intent ? ` (Intent: ${step.intent})` : ''}`);
  return ['### Steps', ...steps];
};

const buildPlanRisksSection = (plan: PlanArtifact['plan']): string[] =>
  plan.risks?.length ? ['### Risks', ...plan.risks.map(risk => `- ${formatPlanRisk(risk)}`)] : [];

const buildOriginalPlanSection = (originalPlan: PlanArtifact | undefined, repoName: string): string => {
  if (!originalPlan) return '## Original Plan (context)\nNo original plan artifact is available for this review.';
  const { plan } = originalPlan;
  return [
    '## Original Plan (context)',
    `**Plan artifact:** ${originalPlan.path}`,
    `**Action:** ${plan.action}`,
    `**Summary:** ${plan.summary}`,
    ...buildPlanStepsSection(plan),
    ...buildPlanFilesSection(plan, repoName),
    ...buildPlanRisksSection(plan),
  ].join('\n');
};

const buildInstructionsSection = (repoName: string): string =>
  [
    '## Instructions',
    '- Resolve every issue listed under Issues To Resolve.',
    '- Preserve the intent of the original plan and reference the plan artifact above.',
    `- \`affectedRepositories\` must be exactly \`["${repoName}"]\`.`,
    `- Every file path must live under ${repoName}/.`,
  ].join('\n');

const joinSections = (ticketKey: string, sections: ResolutionSections): string => {
  const { reviewArtifact, issues, originalPlan, repoName } = sections;
  return [
    buildHeaderSection(ticketKey, sections),
    `## Review Summary\n${reviewArtifact.review.summary}`,
    buildIssuesSection(issues),
    buildSuggestionsSection(reviewArtifact.review.suggestions),
    buildOriginalPlanSection(originalPlan, repoName),
    buildInstructionsSection(repoName),
  ].filter(section => section.length > 0).join('\n\n');
};

export const buildReviewResolutionTicket = (options: {
  reviewArtifact: ReviewArtifact;
  originalPlan?: PlanArtifact;
  severityFilter: ReviewSeverityFilter;
  repoName: string;
}): TicketArtifact => {
  const { reviewArtifact, originalPlan, severityFilter, repoName } = options;
  const issues = filterReviewIssues(reviewArtifact.review.issues, severityFilter);
  const ticketKey = deriveReviewResolutionTicketKey(reviewArtifact.path);
  const sections = { reviewArtifact, issues, severityFilter, originalPlan, repoName };
  return { ticketKey, content: joinSections(ticketKey, sections), path: reviewArtifact.path };
};
