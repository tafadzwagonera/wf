import { z } from 'zod';
import { REVIEW_RISK_EXPOSURE } from '../constants';
import { riskProbabilitySchema } from './risk.schema';

export const nullableOptional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(v => (v === null ? undefined : v), schema.optional());

export const reviewTraceValueChangeSchema = z.object({
  name: z.string(),
  before: nullableOptional(z.json()),
  after: nullableOptional(z.json()),
});

export type ReviewTraceCallStackNode = {
  frame: string;
  children?: ReviewTraceCallStackNode[];
};

export const reviewTraceCallStackNodeSchema: z.ZodType<ReviewTraceCallStackNode> = z.object({
  frame: z.string(),
  children: nullableOptional(z.lazy(() => z.array(reviewTraceCallStackNodeSchema))),
});

export type ReviewTraceCapturedEntry = { name: string; value: unknown };
export type ReviewTraceChangeEntry = { name: string; before?: unknown; after?: unknown };

export type ReviewTraceStateNode = {
  frame: string;
  captured?: ReviewTraceCapturedEntry[];
  changes?: ReviewTraceChangeEntry[];
  children?: ReviewTraceStateNode[];
};

export const convertCapturedToEntries = (value: unknown): unknown => {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.entries(value).map(([name, val]) => ({ name, value: val }));
  }
  return value;
};

export const convertChangesToEntries = (value: unknown): unknown => {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.entries(value).map(([name, val]) => {
      if (val && typeof val === 'object' && ('before' in val || 'after' in val)) {
        const objVal = val as Record<string, unknown>;
        return { name, before: objVal.before, after: objVal.after };
      }
      return { name, after: val };
    });
  }
  return value;
};

export const reviewTraceStateNodeSchema: z.ZodType<ReviewTraceStateNode> = z.object({
  frame: z.string(),
  captured: nullableOptional(
    z.preprocess(convertCapturedToEntries,
      z.array(z.object({
        name: z.string(),
        value: z.json(),
      }))
    )
  ).describe('variables observed at this frame'),
  changes: nullableOptional(
    z.preprocess(convertChangesToEntries,
      z.array(reviewTraceValueChangeSchema)
    )
  ).describe('values changed since the previous frame'),
  children: nullableOptional(z.lazy(() => z.array(reviewTraceStateNodeSchema)))
    .describe('nested child frames, depth mirrors callStack nesting'),
});

export const reviewTraceStateTransitionSchema = z.object({
  from: nullableOptional(z.string()),
  to: nullableOptional(z.string()),
  steps: nullableOptional(z.array(reviewTraceStateNodeSchema))
    .describe('frame-aligned tree of state mirroring the call stack, not a flat list when the traced path nests'),
});

export const diffSegmentSchema = z.object({
  file: z.string(),
  patch: z.string(),
});

export const codeIssueSeveritySchema = z.enum(['error', 'warning', 'info']);

export const formatIssueFileLocation = (issue: { file?: string; line?: number; endLine?: number }): string => {
  if (!issue.file) return '';
  if (!issue.line) return issue.file;
  const endSuffix = issue.endLine && issue.endLine > issue.line ? '-' + issue.endLine : '';
  return issue.file + ':' + issue.line + endSuffix;
};

export const evidenceCitationSchema = z.object({
  file: z.string(),
  line: z.number().int().positive(),
  quote: nullableOptional(z.string()).describe('exact text of the cited line, used to verify the citation'),
  note: nullableOptional(z.string()),
});

export type EvidenceCitation = z.infer<typeof evidenceCitationSchema>;

export const entryPointTraceSchema = z.array(evidenceCitationSchema)
  .describe('call chain from the route, handler or command to the code the risk concerns, one file:line:quote step per hop');

export type EntryPointTrace = z.infer<typeof entryPointTraceSchema>;

export const issueEntryPointTraceSchema = z.object({
  entryPoint: z.string().describe('user-reachable entry point (route, handler, CLI command)'),
  steps: nullableOptional(z.array(evidenceCitationSchema))
    .describe('call chain from entry point to issue location, each step with file:line:quote'),
});

export type IssueEntryPointTrace = z.infer<typeof issueEntryPointTraceSchema>;

export const concreteTriggerSchema = z.object({
  input: z.string().describe('specific input or state that produces wrong output'),
  expectedOutput: z.string().describe('output the code should produce for this input'),
  actualOutput: z.string().describe('output the code produces today for this input'),
  triggerPath: nullableOptional(z.array(evidenceCitationSchema))
    .describe('file:line:quote citations from entry point to triggering condition; required for an error to keep its severity'),
});

export type ConcreteTrigger = z.infer<typeof concreteTriggerSchema>;

export const formatEvidenceCitation = (citation: EvidenceCitation): string =>
  citation.file + ':' + citation.line + (citation.note ? ' — ' + citation.note : '');

export const codeIssueSchema = z.object({
  severity: codeIssueSeveritySchema,
  risk: nullableOptional(riskProbabilitySchema)
    .describe(`probability (0 to 1) that ${REVIEW_RISK_EXPOSURE}`),
  message: z.string(),
  file: nullableOptional(z.string()),
  line: nullableOptional(z.number()),
  endLine: nullableOptional(z.number()),
  quote: nullableOptional(z.string())
    .describe('exact text of the issue line, used to verify the line number'),
  origin: nullableOptional(z.enum(['comment-policy', 'documentation']))
    .describe('comment, JSDoc, README and Markdown findings must be "documentation" and carry no risk'),
  suggestion: nullableOptional(z.string()),
  evidence: nullableOptional(z.array(evidenceCitationSchema))
    .describe('file:line citations that substantiated this issue during hypothesis validation'),
  unverified: nullableOptional(z.boolean())
    .describe('set by wf when a warning or error lacks a verified citation; it keeps its severity and shows as info'),
  entryPointTrace: nullableOptional(issueEntryPointTraceSchema)
    .describe('call chain from user-reachable entry point to issue location; required for warning+ tiers'),
  concreteTrigger: nullableOptional(concreteTriggerSchema)
    .describe('specific input/state producing wrong output with cited code path; required for an error to keep its severity'),
  evidenceDemotion: nullableOptional(codeIssueSeveritySchema)
    .describe('set by wf post-processing when issue lacks its severity tier\'s proof; demoted to this tier'),
});

export const reviewPresentationIssueRowSchema = z.object({
  issue: codeIssueSchema,
  suggestion: nullableOptional(z.string()),
});

export const codeReviewPresentationSchema = z.object({
  issueRows: z.array(reviewPresentationIssueRowSchema),
  unmatchedSuggestions: z.array(z.string()),
});

export const processedCodeReviewSchema = z.lazy(() =>
  z.object({
    review: codeReviewSchema,
    presentation: codeReviewPresentationSchema,
  })
);

export const codeReviewSchema = z.object({
  summary: z.string(),
  issues: z.array(codeIssueSchema),
  executionMode: nullableOptional(z.enum(['standard', 'agent', 'cli'])),
  repairStrategy: nullableOptional(z.enum(['validation'])),
  traceProvenance: nullableOptional(z.enum(['evidence-based', 'best-effort', 'unavailable'])),
  callStack: nullableOptional(z.array(reviewTraceCallStackNodeSchema)),
  stateTransition: nullableOptional(reviewTraceStateTransitionSchema),
  suggestions: z.array(z.string()),
  approved: z.boolean()
    .describe('false is a veto and must be explained in approvalReason; the tool still blocks on risky issues'),
  approvalReason: nullableOptional(z.string())
    .describe('required when approved is false: why the review is vetoed'),
  modelApproved: nullableOptional(z.boolean()),
});

const codeIssueModelOutputSchema = codeIssueSchema.omit({ unverified: true, evidenceDemotion: true });

const requireTraceField = (
  context: z.RefinementCtx,
  field: 'callStack' | 'stateTransition',
  isPresent: boolean,
): void => {
  if (isPresent) return;
  context.addIssue({
    code: 'custom',
    path: [field],
    message: `${field} must contain ${field === 'callStack' ? 'a frame' : 'a step'} unless traceProvenance is unavailable`,
  });
};

const requireReviewTrace = (review: z.infer<typeof codeReviewSchema>, context: z.RefinementCtx): void => {
  if (review.traceProvenance === 'unavailable') return;
  requireTraceField(context, 'callStack', Boolean(review.callStack?.length));
  requireTraceField(context, 'stateTransition', Boolean(review.stateTransition?.steps?.length));
};

export const codeReviewModelOutputSchema = codeReviewSchema
  .omit({ modelApproved: true, executionMode: true, repairStrategy: true })
  .extend({ issues: z.array(codeIssueModelOutputSchema) })
  .superRefine((review, context) => {
    if (!review.approved && !review.approvalReason?.trim()) {
      context.addIssue({
        code: 'custom',
        path: ['approvalReason'],
        message: 'approvalReason is required when approved is false',
      });
    }
    requireReviewTrace(review, context);
  });

export const reviewApprovalResponseSchema = z
  .object({
    approved: z.boolean(),
    approvalReason: nullableOptional(z.string()),
  })
  .superRefine((response, context) => {
    if (response.approved || response.approvalReason?.trim()) return;
    context.addIssue({
      code: 'custom',
      path: ['approvalReason'],
      message: 'approvalReason is required when approved is false',
    });
  });

export const reviewApprovalResponseJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['approved', 'approvalReason'],
  properties: {
    approved: { type: 'boolean' },
    approvalReason: { type: ['string', 'null'] },
  },
};

export type ReviewApprovalResponse = z.infer<typeof reviewApprovalResponseSchema>;

const reviewResolutionDecisionChoices = ['resolve-all', 'resolve-errors-warnings', 'exit'] as const;

export const reviewResolutionDecisionSchema = z
  .object({
    choice: z.enum(reviewResolutionDecisionChoices),
    reason: nullableOptional(z.string()),
  })
  .superRefine((decision, context) => {
    if (decision.choice === 'exit' || decision.reason?.trim()) return;
    context.addIssue({
      code: 'custom',
      path: ['reason'],
      message: 'reason is required when choice is not exit',
    });
  });

export const buildResolutionDecisionOutputSchema = (choices: readonly string[]) => ({
  type: 'object',
  additionalProperties: false,
  required: ['choice', 'reason'],
  properties: {
    choice: { type: 'string', enum: [...choices] },
    reason: { type: 'string' },
  },
});

export type CodeIssue = z.infer<typeof codeIssueSchema>;
export type CodeIssueSeverity = z.infer<typeof codeIssueSeveritySchema>;
export type CodeReview = z.infer<typeof codeReviewSchema>;
export type CodeReviewPresentation = z.infer<typeof codeReviewPresentationSchema>;
export type DiffSegment = z.infer<typeof diffSegmentSchema>;
export type ProcessedCodeReview = z.infer<typeof processedCodeReviewSchema>;
export type ReviewPresentationIssueRow = z.infer<typeof reviewPresentationIssueRowSchema>;
export type ReviewTraceStateTransition = z.infer<typeof reviewTraceStateTransitionSchema>;
export type ReviewTraceValueChange = z.infer<typeof reviewTraceValueChangeSchema>;

export const REVIEW_VERDICT_APPROVED = 'Approved' as const;
export const REVIEW_VERDICT_CHANGES_REQUESTED = 'Changes requested' as const;
