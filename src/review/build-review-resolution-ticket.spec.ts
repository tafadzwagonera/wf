import type { PlanArtifact, ReviewArtifact } from '../common/types/agent.schema';
import type { CodeIssue } from '../common/types/review.schema';
import {
  buildReviewResolutionTicket,
  deriveReviewResolutionTicketKey,
  filterReviewIssues,
} from './build-review-resolution-ticket';

const createMockIssue = (overrides: Partial<CodeIssue> = {}): CodeIssue => ({
  severity: 'info', message: 'issue message', ...overrides,
});

const createMockReviewArtifact = (issues: CodeIssue[], overrides: Partial<ReviewArtifact['review']> = {}): ReviewArtifact => ({
  review: { summary: 'Review summary', issues, suggestions: [], approved: true, ...overrides },
  path: '/wf/repo/jira/PROJ-1-review.md',
  approved: true,
});

const createMockPlanArtifact = (): PlanArtifact => ({
  action: 'fix',
  path: '/wf/repo/jira/2026-01-01-abc-fix-plan.json',
  plan: {
    action: 'fix', summary: 'Original plan summary', estimatedComplexity: 'low',
    steps: [{ description: 'First step', intent: 'step intent' }],
    affectedRepositories: ['repo-a', 'repo-b'],
    affectedFiles: ['repo-a/src/a.ts', 'repo-b/src/b.ts', { filePath: 'src/c.ts', status: 'found' }],
    risks: [{ description: 'Plan risk', severity: 'medium', risk: 0.4 }],
  },
});

const buildContent = (options: {
  reviewArtifact?: ReviewArtifact; originalPlan?: PlanArtifact; severityFilter?: 'all' | 'errors-warnings';
}): string =>
  buildReviewResolutionTicket({
    reviewArtifact: options.reviewArtifact ?? createMockReviewArtifact([createMockIssue()]),
    originalPlan: options.originalPlan,
    severityFilter: options.severityFilter ?? 'all',
    repoName: 'repo-a',
  }).content;

describe('build review resolution ticket', () => {
  describe('deriveReviewResolutionTicketKey', () => {
    it.each([
      ['/x/PROJ-1-review.md', 'PROJ-1-review'],
      ['/x/PROJ-1-repo-a-review.md', 'PROJ-1-repo-a-review'],
      ['/x/my-plan-review.md', 'my-plan-review'],
    ])('derives %s to %s', (reviewPath, key) => {
      expect(deriveReviewResolutionTicketKey(reviewPath)).toBe(key);
    });
  });

  describe('filterReviewIssues', () => {
    const issues = [
      createMockIssue({ severity: 'error', risk: 1, message: 'real error' }),
      createMockIssue({ severity: 'warning', risk: 1, message: 'real warning' }),
      createMockIssue({ severity: 'error', risk: 0.05, message: 'demoted error' }),
    ];

    it('keeps everything for the all filter', () => {
      expect(filterReviewIssues(issues, 'all')).toHaveLength(3);
    });

    it('drops issues displayed as info for the errors-warnings filter', () => {
      expect(filterReviewIssues(issues, 'errors-warnings').map(issue => issue.message))
        .toEqual(['real error', 'real warning']);
    });
  });

  describe('buildReviewResolutionTicket', () => {
    it('returns the review key, content and review path', () => {
      const reviewArtifact = createMockReviewArtifact([createMockIssue()]);

      const ticket = buildReviewResolutionTicket({
        reviewArtifact, severityFilter: 'all', repoName: 'repo-a',
      });

      expect(ticket.ticketKey).toBe('PROJ-1-review');
      expect(ticket.path).toBe(reviewArtifact.path);
    });

    it('states the filtered scope', () => {
      const reviewArtifact = createMockReviewArtifact([
        createMockIssue({ severity: 'error', risk: 1 }),
        createMockIssue({ severity: 'warning', risk: 1 }),
        createMockIssue({ severity: 'info' }),
      ]);

      const content = buildContent({ reviewArtifact, severityFilter: 'errors-warnings' });

      expect(content).toContain('errors and warnings only (2 of 3)');
    });

    it('lists each issue with label, location, suggestion and evidence', () => {
      const reviewArtifact = createMockReviewArtifact([createMockIssue({
        severity: 'error', risk: 1, message: 'Null deref', file: 'src/a.ts', line: 7,
        suggestion: 'Guard it', evidence: [{ file: 'src/a.ts', line: 7, note: 'dereference' }],
      })]);

      const content = buildContent({ reviewArtifact });

      expect(content).toContain('- [error (risk 1)] Null deref (src/a.ts:7)');
      expect(content).toContain('Suggestion: Guard it');
      expect(content).toContain('Evidence: src/a.ts:7 — dereference');
    });

    it('lists UI evidence citations under an issue', () => {
      const reviewArtifact = createMockReviewArtifact([createMockIssue({
        severity: 'warning', message: 'Heading missing', uiEvidence: [{ scenario: 'title', file: 'screenshot-1.png', note: 'no h1' }],
      })]);

      expect(buildContent({ reviewArtifact })).toContain('  - UI evidence: title/screenshot-1.png — no h1');
    });

    it('describes the original plan and drops files under other repos', () => {
      const content = buildContent({ originalPlan: createMockPlanArtifact() });

      expect(content).toContain('/wf/repo/jira/2026-01-01-abc-fix-plan.json');
      expect(content).toContain('Original plan summary');
      expect(content).toContain('1. First step (Intent: step intent)');
      expect(content).toContain('repo-a/src/a.ts');
      expect(content).toContain('src/c.ts');
      expect(content).not.toContain('repo-b/src/b.ts');
      expect(content).toContain('[medium, risk 0.4] Plan risk');
    });

    it('falls back to a sentence when there is no original plan', () => {
      expect(buildContent({})).toContain('No original plan artifact is available for this review.');
    });

    it('omits the suggestions section when there are none', () => {
      expect(buildContent({})).not.toContain('## Reviewer Suggestions');
    });

    it('includes reviewer suggestions when present', () => {
      const reviewArtifact = createMockReviewArtifact([createMockIssue()], { suggestions: ['Add tests'] });

      expect(buildContent({ reviewArtifact })).toContain('## Reviewer Suggestions\n- Add tests');
    });

    it('requires affectedRepositories to be exactly the repo', () => {
      expect(buildContent({})).toContain('`["repo-a"]`');
    });
  });
});
