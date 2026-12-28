import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  INVESTIGATOR_AGENT_NAME,
  resolutionHistoryGuidance,
  subAgentBriefRule,
  subAgentEvidenceRule,
  headlessPipelineInstruction,
  reviewScopeRule,
  patternGroundingRule,
  planChangePrinciple,
  formatUiDesignScreenshotPathsPromptSection,
  formatUiDesignScreenshotsPlanPromptSection,
  buildUiDesignComplianceSystemPromptSection,
  planFileListingInstructions,
  planStepPrinciples,
  buildQualityRetryFeedback,
  buildPlanReferenceExample,
  maxFrameworkEvidenceSubAgents,
  planSubAgentGuidance,
  planDelegationOutputCheck,
  implementerSearchRule,
  implementerDeleteOrphanRule,
  generatedNamingGuidance,
  needleSearchReminder,
  buildReviewPrompt,
  reviewResolutionDecisionSystemPrompt,
  buildReviewResolutionDecisionPrompt,
  reviewInstructions,
  reviewTraceGuidance,
  reviewSubAgentGuidance,
  resumedReviewDelegationReminder,
  investigatorSubAgentInstructions,
  investigatorLaunchSuffix,
  reviewOutputSchema,
  buildReviewApprovalPrompt,
  reviewApprovalSystemPrompt,
  CROSS_REPO_CITATION_RULE,
  EVIDENCE_REQUIREMENT_RULE,
  GRADUATED_EVIDENCE_RULE,
  subAgentSplitRule,
} from './prompt-fragments';
import { codeReviewModelOutputSchema, codeReviewSchema } from '../../common/types/review.schema';
import { createTempDir } from '../../common/testing/temp-dir';
import { validatePlanQuality } from '../../plan';
import type { TestInfraContext } from '../../common/types/detection.schema';

describe('resolutionHistoryGuidance', () => {
  const repeatedIssues = [{ severity: 'warning' as const, message: 'Unused import left behind', file: 'src/a.ts' }];

  it('is empty when there is no history', () => {
    expect(resolutionHistoryGuidance(undefined, { hasSubAgentTool: true })).toBe('');
  });

  it('lists repeated issues as code-found facts', () => {
    const text = resolutionHistoryGuidance({ repeatedIssues }, { hasSubAgentTool: false });

    expect(text).toContain('src/a.ts');
    expect(text).toContain('Unused import left behind');
  });

  it('does not claim a fix failed when no issue repeated', () => {
    const text = resolutionHistoryGuidance({ repeatedIssues: [] }, { hasSubAgentTool: false });

    expect(text).not.toContain('found again');
    expect(text).toContain('No issues repeated');
  });

  it('names only previous artefacts that exist on disk', () => {
    const dir = createTempDir('history');
    const existing = path.join(dir, 'round-1.diff');
    fs.writeFileSync(existing, 'diff');
    const missing = path.join(dir, 'missing-plan.json');

    const text = resolutionHistoryGuidance(
      { previousPlanPath: missing, previousDiffPath: existing, repeatedIssues }, { hasSubAgentTool: true }
    );

    expect(text).toContain(existing);
    expect(text).not.toContain(missing);
  });

  it('asks for one low-cost sub-agent when a sub-agent tool is available', () => {
    const dir = createTempDir('history');
    const planPath = path.join(dir, 'plan.json');
    fs.writeFileSync(planPath, '{}');

    const text = resolutionHistoryGuidance(
      { previousPlanPath: planPath, repeatedIssues }, { hasSubAgentTool: true }
    );

    expect(text).toContain(subAgentBriefRule);
    expect(text).toContain(subAgentEvidenceRule);
    expect(text).toContain('low-cost');
  });

  it('keeps only the repeated issue list without a sub-agent tool', () => {
    const dir = createTempDir('history');
    const planPath = path.join(dir, 'plan.json');
    fs.writeFileSync(planPath, '{}');

    const text = resolutionHistoryGuidance(
      { previousPlanPath: planPath, repeatedIssues }, { hasSubAgentTool: false }
    );

    expect(text).toContain('Unused import left behind');
    expect(text).not.toContain('low-cost');
    expect(text).not.toContain(planPath);
  });
});

describe('buildReviewApprovalPrompt', () => {
  it('lists no issues and prints the diff under a Diff heading', () => {
    const prompt = buildReviewApprovalPrompt({ issues: [], diff: 'the-diff' });

    expect(prompt).toContain('The review found no issues.');
    expect(prompt).toContain('Diff:\nthe-diff');
  });

  it.each([
    ['no file, no risk, no flags', { severity: 'info', message: 'm' }, '1. info (risk none): m'],
    ['file without line', { severity: 'warning', risk: 0.5, file: 'a.ts', message: 'm' }, '1. warning (risk 0.5) a.ts: m'],
    ['file with line', { severity: 'error', risk: 0, file: 'a.ts', line: 7, message: 'm' }, '1. error (risk 0) a.ts:7: m'],
    [
      'every flag',
      {
        severity: 'info', risk: 1, message: 'm', origin: 'documentation', unverified: true, evidenceDemotion: 'info',
      },
      '1. info (risk 1) [documentation, unverified, evidence-demoted-to-info]: m',
    ],
  ] as const)('formats an issue with %s', (_name, issue, expected) => {
    const prompt = buildReviewApprovalPrompt({ issues: [{ ...issue }], diff: 'd' });

    expect(prompt).toContain(`Issues found by the review:\n${expected}\n`);
  });
});

describe('reviewApprovalSystemPrompt', () => {
  it('describes the diff as the review diff, not a summary', () => {
    expect(reviewApprovalSystemPrompt).toContain('the review diff');
    expect(reviewApprovalSystemPrompt).not.toContain(['summary', 'of the diff'].join(' '));
  });
});

describe('reviewResolutionDecisionSystemPrompt', () => {
  it('keeps source line breaks and indentation out of the prompt', () => {
    expect(reviewResolutionDecisionSystemPrompt).not.toContain('\n');
    expect(reviewResolutionDecisionSystemPrompt).not.toContain('  ');
    expect(reviewResolutionDecisionSystemPrompt).toContain('found. You receive the issues and the review diff.');
  });

  it.each([
    'operability (performance, maintainability, reliability), security or user experience',
    'choose resolve-all',
    'resolve-errors-warnings is offered',
    'choose exit',
    'bug-free software is impossible',
    'add up the risk of the issues you would leave unresolved',
    'issues that share one trigger once, at their highest risk',
    'more than 0.2',
    'independent small risks add up',
  ])('frames the choice with %s', fragment => {
    expect(reviewResolutionDecisionSystemPrompt.toLowerCase()).toContain(fragment);
  });

  it('builds a user prompt that lists the issues, every allowed choice and the diff', () => {
    const prompt = buildReviewResolutionDecisionPrompt({
      issues: [{ severity: 'error' as const, message: 'bad', file: 'a.ts' }],
      diff: 'DIFF-BODY',
      allowedChoices: ['resolve-all', 'exit'],
    });

    expect(prompt).toContain('Issues found by the review:\n1. error (risk none) a.ts: bad\n');
    expect(prompt).not.toContain('undefined');
    expect(prompt).toContain('DIFF-BODY');
    expect(prompt).toContain('resolve-all, exit');
  });
});

describe('headlessPipelineInstruction', () => {
  it('frames headless operation: decide from guidance, no final questions', () => {
    expect(headlessPipelineInstruction).toContain('You run headless inside an automated CLI pipeline');
    expect(headlessPipelineInstruction).toContain('Resolve ambiguity yourself');
    expect(headlessPipelineInstruction).toContain('never with questions or offers of further work');
  });
});

describe('patternGroundingRule', () => {
  it.each(['naming, structural, or convention', 'actually exists in the codebase', 'only read the diff'])(
    'contains %s',
    fragment => {
      expect(patternGroundingRule).toContain(fragment);
    }
  );
});

describe('reviewScopeRule', () => {
  it.each(['application source code only', '`.wf/`', 'jira/', 'bitbucket/', 'github/', 'because'])(
    'contains %s',
    fragment => {
      expect(reviewScopeRule).toContain(fragment);
    }
  );
});

describe('buildReviewPrompt', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('requires grounded traces for executable changes', () => {
    expect(reviewTraceGuidance).toContain('changed function, composable, or component');
    expect(reviewTraceGuidance).toContain('read-only file reads');
    expect(reviewTraceGuidance).toContain('no executable code');
    expect(reviewTraceGuidance).toContain('Do not fabricate');
  });

  it('includes the sub-agent delegation guidance', () => {
    expect(buildReviewPrompt({ diff: 'DIFF', guidelines: [] })).toContain(reviewSubAgentGuidance);
  });

  it('includes frame-aligned tree guidance in trace principles', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    expect(prompt).toContain('frame-aligned');
  });

  it('keeps the issue message plain and applies the constructive tone only to the suggestion', () => {
    expect(reviewInstructions).toContain('State the issue "message" plainly');
    expect(reviewInstructions).toContain('Tone guidance never softens or rewrites it');
    expect(reviewInstructions).toContain('Apply a constructive tone only to the "suggestion"');
    expect(reviewInstructions).toContain('ask whether the implementation is intentional');
    expect(reviewInstructions).toContain('or prescribing a solution with confidence');
  });

  it('offers suggestions that rest on unconfirmed assumptions conditionally', () => {
    expect(reviewInstructions).toContain('rests on an assumption the diff cannot confirm');
    expect(reviewInstructions).toContain('offer it conditionally and name the assumption');
    expect(reviewInstructions).toContain('welcome in one codebase and unwelcome in another');
  });

  it('keeps evidence and citation judgment with the main review agent', () => {
    expect(reviewInstructions).toContain('Only the main agent');
    expect(reviewInstructions.replaceAll(/\s+/g, ' ')).toContain(
      'assesses evidence and citations gathered by sub-agents for consistency and potential user impact'
    );
    expect(reviewInstructions.replaceAll(/\s+/g, ' ')).toContain('adjusts the severity of a review issue');
  });

  it('includes mirrored-nesting phrase in trace principles', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    expect(prompt).toContain('mirror the callStack nesting');
  });

  it('references captured and changes fields by name in trace guidance', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    expect(prompt).toContain('`captured`');
    expect(prompt).toContain('`changes`');
  });

  it('example stateTransition has entry-array captured and changes', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    expect(prompt).toContain('"captured":[');
    expect(prompt).toContain('"changes":[');
    expect(prompt).toContain('{"name"');
  });

  it('example stateTransition steps are non-empty with entry arrays', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    expect(prompt).toContain('"steps":[');
    expect(prompt).toContain('"frame":"Service.method(params)"');
    expect(prompt).toContain('"frame":"Helper.transform(input)"');
    expect(prompt).toContain('"approved":true');
  });

  it('puts approvalReason in an example that parses with the model output schema', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    const schemaLineStart = prompt.indexOf('{"summary"');
    const schemaLineEnd = prompt.indexOf('\n', schemaLineStart);
    const jsonLine = prompt.substring(schemaLineStart, schemaLineEnd);
    expect(jsonLine).toContain('"approvalReason"');
    expect(jsonLine.indexOf('"approvalReason"')).toBeLessThan(jsonLine.indexOf('"approved"'));
    expect(codeReviewModelOutputSchema.safeParse(JSON.parse(jsonLine)).success).toBe(true);
  });

  it('tells the model the 0.2 gate and that a veto needs an approvalReason', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    expect(prompt).toContain('0.2');
    expect(prompt).toContain('always say why in');
    expect(prompt).toContain('approvalReason');
    expect(prompt).toContain('a veto without a reason is rejected and re-requested');
  });

  it('tells the model to leave approved true when the issues already explain a rejection', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    expect(prompt).toContain('Leave "approved" true when your issues alone explain the rejection');
    expect(prompt).not.toContain('reject only with clear justification');
  });

  it('tells the model to return the final review once, after every sub-agent report, and not to resubmit', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    expect(prompt).toContain('Return the final review exactly once, after every sub-agent report has arrived.');
    expect(prompt).toContain('do not return it again to revise, extend or polish it');
    expect(prompt.indexOf('Return the final review exactly once')).toBeLessThan(prompt.indexOf('Minify the JSON'));
  });

  it('reviewOutputSchema example JSON line is valid and has nested stateTransition with entry arrays', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    const schemaLineStart = prompt.indexOf('{"summary"');
    const schemaLineEnd = prompt.indexOf('\n', schemaLineStart);
    const jsonLine = prompt.substring(schemaLineStart, schemaLineEnd);
    const parsed = JSON.parse(jsonLine);
    expect(parsed.stateTransition).toBeDefined();
    expect(parsed.stateTransition.steps).toBeDefined();
    expect(Array.isArray(parsed.stateTransition.steps)).toBe(true);
    expect(parsed.stateTransition.steps.length).toBeGreaterThan(0);
    const step = parsed.stateTransition.steps[0];
    expect(Array.isArray(step.captured)).toBe(true);
    expect(Array.isArray(step.changes)).toBe(true);
    expect(step.children).toBeDefined();
    expect(Array.isArray(step.children)).toBe(true);
    expect(step.children.length).toBeGreaterThan(0);
  });

  it('instructs the model to estimate per-issue risk and includes risk in the schema example', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    expect(prompt).toContain('probability');
    expect(prompt).toContain('risk of 0.2 or above');
    const schemaLineStart = prompt.indexOf('{"summary"');
    const schemaLineEnd = prompt.indexOf('\n', schemaLineStart);
    const parsed = JSON.parse(prompt.substring(schemaLineStart, schemaLineEnd));
    expect(parsed.issues.some((issue: { risk?: number }) => typeof issue.risk === 'number')).toBe(true);
  });

  it('defines risk as live-user exposure and teaches how to estimate it', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    expect(prompt).toContain(
      'the probability (0 to 1) that a real user of the live system encounters the issue, '
      + 'given how often the triggering input or state occurs in production, how many users reach it, '
      + 'and whether guards, gating or config make it rare or unreachable',
    );
    const flattened = prompt.replaceAll(/\s+/g, ' ');
    expect(prompt).not.toContain('manifests in reality');
    expect(flattened).toContain('how often does the triggering input or state occur in real use');
    expect(flattened).toContain('how many users are exposed (everyone, one market, an admin only)');
    expect(flattened).toContain(
      'do guards, validation, feature gating or config upstream make it rare or unreachable',
    );
    expect(flattened).toContain('Score low (<= 0.3) when only a rare path reaches it');
    expect(flattened).toContain(
      'A path gated behind a feature flag, environment variable, role or config that is off or restricted '
      + 'in production is rare: score it at or below 0.3 unless the diff shows it is common',
    );
    expect(flattened).toContain('treat a layout shift below the first screen as off-screen');
    expect(flattened).toContain(
      'estimate how likely the path is reached in production, then how likely the triggering input occurs once it is '
      + 'reached; risk is the product, so it never exceeds the chance the path is reached',
    );
    expect(flattened).toContain('state the gate, flag or config that bounds the path in the issue message');
    expect(flattened).toContain(
      'A failure on every invocation does not make the issue common when a production gate prevents invocation',
    );
    expect(flattened).toContain('what the person who hits it perceives');
  });

  it('requires the validating sub-agent to report the evidence that bounds frequency', () => {
    const flattened = reviewSubAgentGuidance.replaceAll(/\s+/g, ' ');
    expect(flattened).toContain(
      'the callers or entry points, and the guard, gate or config that decides how often the path runs',
    );
    expect(flattened).toContain('the viewport position and timing');
    expect(flattened).toContain('main agent decides whether that evidence shows the path is rare');
    expect(flattened).toContain('then adjusts risk or severity');
    expect(flattened).toContain('or discards the issue');
  });

  it('gives each candidate warning or error its own validating sub-agent, and info issues in a file one shared', () => {
    const flattened = reviewSubAgentGuidance.replaceAll(/\s+/g, ' ');
    expect(flattened).toContain('Give each candidate warning or error its own sub-agent');
    expect(flattened).toContain('every one is validated in an isolated context');
    expect(flattened).toContain(
      'candidate info issues in the same file may share one sub-agent that reports each issue\'s evidence separately',
    );
  });

  it('shows a low-risk warning code issue and a low-risk info UI issue in the schema example', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    const schemaLineStart = prompt.indexOf('{"summary"');
    const schemaLineEnd = prompt.indexOf('\n', schemaLineStart);
    const parsed = codeReviewSchema.parse(JSON.parse(prompt.substring(schemaLineStart, schemaLineEnd)));
    const lowRiskWarning = parsed.issues.find(issue => issue.severity === 'warning' && (issue.risk ?? 1) < 0.2);
    const lowRiskUiInfo = parsed.issues.find(
      issue => issue.severity === 'info' && (issue.risk ?? 1) <= 0.3 && issue.message.includes('layout shift'),
    );
    expect(lowRiskWarning).toBeDefined();
    expect(lowRiskUiInfo).toBeDefined();
  });

  it('instructs the model to omit risk entirely for documentation issues and shows a risk-less example', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    expect(prompt).toContain('never attach a risk score to them');
    expect(prompt).toContain('omit the "risk" field entirely');
    const schemaLineStart = prompt.indexOf('{"summary"');
    const schemaLineEnd = prompt.indexOf('\n', schemaLineStart);
    const parsed = JSON.parse(prompt.substring(schemaLineStart, schemaLineEnd));
    expect(parsed.issues.some((issue: { risk?: number }) => issue.risk === undefined)).toBe(true);
  });

  it('instructs the model to tag documentation issues with origin "documentation" so they never block approval', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    expect(prompt).toContain('"origin": "documentation"');
    expect(prompt).toContain('can never block approval');
    const schemaLineStart = prompt.indexOf('{"summary"');
    const schemaLineEnd = prompt.indexOf('\n', schemaLineStart);
    const parsed = JSON.parse(prompt.substring(schemaLineStart, schemaLineEnd));
    const documentationIssue = parsed.issues.find((issue: { origin?: string }) => issue.origin === 'documentation');
    expect(documentationIssue).toBeDefined();
    expect(documentationIssue.risk).toBeUndefined();
  });

  it('keeps risk off documentation example issues and off any example issue about comments or docs', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    const schemaLineStart = prompt.indexOf('{"summary"');
    const schemaLineEnd = prompt.indexOf('\n', schemaLineStart);
    const parsed = JSON.parse(prompt.substring(schemaLineStart, schemaLineEnd));
    const issues: { origin?: string; risk?: number; message: string }[] = parsed.issues;
    const riskBearing = issues.filter(issue => typeof issue.risk === 'number');
    expect(riskBearing.length).toBeGreaterThan(0);
    expect(riskBearing.filter(issue => issue.origin === 'documentation')).toHaveLength(0);
    const documentationTerms = ['comment', 'jsdoc', 'readme', 'markdown'];
    const aboutDocumentation = riskBearing.filter(issue =>
      documentationTerms.some(term => issue.message.toLowerCase().includes(term)),
    );
    expect(aboutDocumentation).toHaveLength(0);
  });

  it('orders code changes, numbered guidelines, instructions, trace guidance, sub-agent guidance and schema', () => {
    const result = buildReviewPrompt({ diff: 'DIFF', guidelines: ['a'] });
    const positions = [
      'Code Changes:', '1. a', reviewInstructions, reviewTraceGuidance, reviewSubAgentGuidance, reviewOutputSchema,
    ].map(section => result.indexOf(section));
    expect(positions.every(position => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('numbers guidelines from 1', () => {
    expect(buildReviewPrompt({ diff: 'D', guidelines: ['a', 'b'] })).toContain('1. a\n2. b');
  });

  it('places the figma section between instructions and trace guidance when supplied', () => {
    const result = buildReviewPrompt({ diff: 'D', guidelines: [], figmaContextSection: 'FIGMA' });
    expect(result.indexOf('FIGMA')).toBeGreaterThan(result.indexOf(reviewInstructions));
    expect(result.indexOf('FIGMA')).toBeLessThan(result.indexOf(reviewTraceGuidance));
  });

  it('omits the figma section and joins instructions to trace guidance directly when not supplied', () => {
    const result = buildReviewPrompt({ diff: 'D', guidelines: [] });
    expect(result).not.toContain('FIGMA');
    expect(result).toContain(`${reviewInstructions}\n${reviewTraceGuidance}`);
  });

  it('joins trace guidance to sub-agent guidance, then two newlines before the schema', () => {
    const result = buildReviewPrompt({ diff: 'D', guidelines: [] });
    expect(result).toContain(`${reviewTraceGuidance}\n${reviewSubAgentGuidance}\n\n${reviewOutputSchema}`);
  });

  it('renders an empty guidelines block without numbered lines', () => {
    const result = buildReviewPrompt({ diff: 'D', guidelines: [] });
    expect(result).toContain(`Review Guidelines:\n\n\n${reviewInstructions}`);
    expect(result).not.toContain('Review Guidelines:\n1. ');
  });

  it('wraps the diff in a triple-backtick fence', () => {
    expect(buildReviewPrompt({ diff: 'DIFF', guidelines: [] })).toContain('```\nDIFF\n```');
  });
});

describe('evidence rule constants', () => {
  it('pins EVIDENCE_REQUIREMENT_RULE', () => {
    expect(EVIDENCE_REQUIREMENT_RULE).toBe(`Evidence rule:
     every warning or error carries at least one evidence citation (documentation findings are exempt); for
     something missing, cite the line where it would live and quote the code that lacks it; report a finding you
     cannot cite as "info" or as "Unverified assumption: ...".`);
  });

  it('pins GRADUATED_EVIDENCE_RULE', () => {
    expect(GRADUATED_EVIDENCE_RULE).toBe(`Graduated evidence rule: evidence requirements match severity tier — info
     needs a citation, warning also needs an entryPointTrace (call chain from user-reachable entry point like a
     route or CLI command to the issue, with file:line:quote at each step), error also needs a concreteTrigger
     (specific input/state producing wrong output, with a triggerPath of file:line:quote citations tracing the code
     path; a trigger without a triggerPath does not count). Issues lacking their tier's proof are demoted one tier
     at a time, not discarded.`);
  });

  it('pins CROSS_REPO_CITATION_RULE', () => {
    expect(CROSS_REPO_CITATION_RULE).toBe(`Cross-repository citations: when a "Related repositories" section is
     present, cite code in a context repository as <repo-basename>/<path> (for example repo-b/src/client.ts); code
     in the reviewed repository keeps its repository-relative path.`);
  });
});

describe('sub-agent rule fragments', () => {
  it.each([
    ['subAgentSplitRule', subAgentSplitRule, 'Sub-agents investigate and the main agent judges'],
    ['subAgentBriefRule', subAgentBriefRule, 'must require file:line citations with the exact'],
    ['subAgentBriefRule', subAgentBriefRule, 'uncited claims will be discarded'],
    ['subAgentEvidenceRule', subAgentEvidenceRule, 'Discard anything a sub-agent reports without file:line evidence'],
  ])('%s contains a stable phrase', (_name, fragment, phrase) => {
    expect(fragment).toContain(phrase);
  });
});

describe('cross-repository citation format', () => {
  it.each([
    ['reviewSubAgentGuidance', reviewSubAgentGuidance],
    ['reviewOutputSchema', reviewOutputSchema],
  ])('%s tells the reviewer to cite context repositories as <repo-basename>/<path>', (_name, fragment) => {
    expect(fragment).toContain(CROSS_REPO_CITATION_RULE);
    expect(fragment).toContain('<repo-basename>/<path>');
  });
});

describe('investigatorSubAgentInstructions', () => {
  it.each([
    'file:line',
    'quote',
    'do not assign severity or risk',
    'never recommend keeping, downgrading or discarding anything',
    'Unverified',
    'read_file',
    'list_files',
    'search_files',
    'run_readonly_command',
    'exact quote of that line',
  ])('contains %s', fragment => {
    expect(investigatorSubAgentInstructions).toContain(fragment);
  });
});

describe('resumedReviewDelegationReminder', () => {
  it('restates that sub-agent delegation still applies', () => {
    expect(resumedReviewDelegationReminder).toMatch(/sub-agent/i);
    expect(resumedReviewDelegationReminder).toMatch(/delegat/i);
  });

  it('tells the reviewer to wait for every dispatched sub-agent result', () => {
    expect(resumedReviewDelegationReminder).toContain(
      'Do not return the final JSON until every sub-agent you dispatched has returned a result.',
    );
    expect(resumedReviewDelegationReminder).toContain('A launch acknowledgement is not a result.');
  });

  it('keeps the reminder as a single unwrapped line', () => {
    expect(resumedReviewDelegationReminder).toBe(
      'This review continues an earlier session. Work done inline in earlier turns does not exempt it: '
      + 'the sub-agent delegation rules above apply in full, so dispatch the ' + INVESTIGATOR_AGENT_NAME
      + ' sub-agent before reading code yourself. Do not return the final JSON until every sub-agent you '
      + 'dispatched has returned a result. A launch acknowledgement is not a result. Wait for outstanding '
      + 'results, read them, and re-check any finding they affect.',
    );
  });
});

describe('reviewSubAgentGuidance', () => {
  it('tells the reviewer to wait for every dispatched sub-agent result', () => {
    expect(reviewSubAgentGuidance).toContain(
      'Do not return the final JSON until every sub-agent you dispatched has returned a result.',
    );
    expect(reviewSubAgentGuidance).toContain('A launch acknowledgement is not a result.');
  });

  it('keeps the wait bullet on a single unwrapped line', () => {
    expect(reviewSubAgentGuidance).toContain(
      '   - Do not return the final JSON until every sub-agent you dispatched has returned a result. '
      + 'A launch acknowledgement is not a result. Wait for outstanding results, read them, and re-check any '
      + 'finding they affect.',
    );
  });

  it('delegates call stack, state transition, and flow-anomaly tracing to parallel read-only sub-agents', () => {
    expect(reviewSubAgentGuidance).toContain('sub-agent');
    expect(reviewSubAgentGuidance).toContain('wf-investigator');
    expect(reviewSubAgentGuidance).toContain('parallel');
    expect(reviewSubAgentGuidance).toContain('call stack');
    expect(reviewSubAgentGuidance).toContain('state captures and mutations');
    expect(reviewSubAgentGuidance).toContain('dead or unreachable code');
    expect(reviewSubAgentGuidance).toContain('impossible states');
  });

  it('requires file:line evidence for every sub-agent claim and discards unevidenced ones', () => {
    expect(reviewSubAgentGuidance).toContain('file:line');
    expect(reviewSubAgentGuidance).toContain('discard');
  });

  it('directs substantiated anomalies into issues with file, line, severity, and risk', () => {
    expect(reviewSubAgentGuidance).toContain('issues');
    expect(reviewSubAgentGuidance).toContain('risk');
  });

  it('falls back to inline tracing when no sub-agent tool is available', () => {
    expect(reviewSubAgentGuidance).toContain('Without a sub-agent tool');
    expect(reviewSubAgentGuidance).toContain('working hypothesis');
    expect(reviewSubAgentGuidance).toContain('"evidence"');
    expect(reviewSubAgentGuidance).toContain('downgrading');
    expect(reviewSubAgentGuidance).toContain('"quote"');
    expect(reviewSubAgentGuidance).toContain('Report one issue per location');
  });

  it('makes review delegation mandatory and puts the citation requirement in every brief', () => {
    expect(reviewSubAgentGuidance).toContain('delegation is mandatory');
    expect(reviewSubAgentGuidance).toContain('Do not investigate inline');
    expect(reviewSubAgentGuidance.replaceAll(/\s+/g, ' ')).toContain(
      'Every brief you give a sub-agent must require file:line citations with the exact quote of each cited line'
    );
    expect(reviewSubAgentGuidance.replaceAll(/\s+/g, ' ')).toContain(
      'must not ask the sub-agent to assign severity or risk, or to downgrade or discard a finding'
    );
  });

  it('explains why mandatory delegation separates investigation from judgment', () => {
    expect(reviewSubAgentGuidance.replaceAll(/\s+/g, ' ')).toContain(
      'The split matters because investigation and judgment pull in opposite directions'
    );
    expect(reviewSubAgentGuidance.replaceAll(/\s+/g, ' ')).toContain(
      'the main agent judges from evidence it did not gather'
    );
  });

  it('asks for low-cost sub-agents in every review dispatch instruction', () => {
    const flattened = reviewSubAgentGuidance.replaceAll(/\s+/g, ' ');

    expect(flattened).toContain('Dispatch the low-cost wf-investigator sub-agents described');
    expect(flattened).toContain('investigation to parallel low-cost read-only sub-agents');
    expect(flattened).toContain('dispatch a low-cost read-only sub-agent to validate');
  });

  it('orders investigation, candidate listing, one parallel validator batch, then the final JSON, and states what the tool counts', () => {
    const flattened = reviewSubAgentGuidance.replaceAll(/\s+/g, ' ');

    expect(flattened).toContain('Work in this order');
    expect(flattened).toContain('one per candidate warning or error, plus one per file that has info issues');
    expect(flattened).toContain('The tool counts investigation and validating dispatches together, so send every validator even when that total is already met');
    expect(flattened).toContain('parallel dispatches in one message');

    const investigate = flattened.indexOf('1. Dispatch the investigation sub-agents');
    const list = flattened.indexOf('2. List every candidate issue');
    const validate = flattened.indexOf('3. Dispatch every validating sub-agent together');
    const finish = flattened.indexOf('4. Return the final JSON only after');

    expect(investigate).toBeGreaterThanOrEqual(0);
    expect(list).toBeGreaterThan(investigate);
    expect(validate).toBeGreaterThan(list);
    expect(finish).toBeGreaterThan(validate);
  });

  it('limits review sub-agents to discovery and recommendations', () => {
    expect(reviewSubAgentGuidance).toContain('only responsible for discovery');
    expect(reviewSubAgentGuidance).toContain('suggestions and recommendations');
    expect(reviewSubAgentGuidance).toContain('main agent must assess');
    expect(reviewSubAgentGuidance.replaceAll(/\s+/g, ' ')).toContain(
      'evidence and citations gathered by sub-agents for consistency and potential user impact'
    );
  });
});

describe('planSubAgentGuidance', () => {
  it('applies delegation to every ticket when the investigator is available', () => {
    expect(planSubAgentGuidance).toContain('sub-agent');
    expect(planSubAgentGuidance).toContain('wf-investigator');
    expect(planSubAgentGuidance).not.toContain('multiple repositories or distinct areas');
  });

  it('tells the planner to wait for every dispatched sub-agent result', () => {
    const flattened = planSubAgentGuidance.replaceAll(/\s+/g, ' ');

    expect(flattened).toContain('Do not return the plan until every sub-agent you dispatched has returned a result.');
    expect(flattened).toContain('A launch acknowledgement is not a result.');
    expect(flattened).toContain('re-check any risk they affect');
  });

  it('makes delegation mandatory and forbids inline risk validation, even for small tickets', () => {
    const flattened = planSubAgentGuidance.replaceAll(/\s+/g, ' ');

    expect(flattened).toContain('whenever the wf-investigator sub-agent is available, delegation is mandatory');
    expect(flattened).toContain('Do not validate risks or step assumptions inline when it is available.');
    expect(flattened).toContain('even when the ticket is small or touches one file');
  });

  it.each([
    ['plan guidance', planSubAgentGuidance],
    ['review guidance', reviewSubAgentGuidance],
    ['resumed review reminder', resumedReviewDelegationReminder],
  ])('keeps %s free of provider tool names', (_label, text) => {
    expect(text).not.toMatch(/Task or Agent|subagent_type|agent_type|fork_turns/);
  });

  it.each([
    ['claude', 'subagent_type', ['fork_turns', 'wf_investigator']],
    ['codex', 'agent_type=wf_investigator', ['subagent_type']],
    ['openai', 'Task tool', ['subagent_type', 'agent_type']],
  ] as const)('shows the %s launch suffix only for its backend', (backend, expected, absent) => {
    expect(investigatorLaunchSuffix[backend]).toContain(expected);
    for (const fragment of absent) expect(investigatorLaunchSuffix[backend]).not.toContain(fragment);
  });

  it('tells Codex to fork no turns when spawning the investigator', () => {
    expect(investigatorLaunchSuffix.codex).toContain('fork_turns=none');
  });

  it('asks for low-cost sub-agents in every plan dispatch instruction', () => {
    const flattened = planSubAgentGuidance.replaceAll(/\s+/g, ' ');

    expect(flattened).toContain('dispatch parallel low-cost read-only sub-agents');
    expect(flattened).toContain('dispatch a low-cost read-only sub-agent to report');
  });

  it('states the per-band dispatch rule once with isolation and separate reporting', () => {
    const flattened = planSubAgentGuidance.replaceAll(/\s+/g, ' ');

    expect(flattened).toContain('so every high-severity risk is validated in an isolated context and each shared sub-agent reports every risk\'s evidence separately');
    expect(flattened).toContain('Fold step assumptions into the band of the risk they would become.');
    expect(flattened).not.toContain('Give each candidate high-severity risk its own sub-agent');
    expect(flattened.split('one shared by all medium-severity risks').length - 1).toBe(1);
  });

  it('decomposes discovery verification into independent sub-agent tasks', () => {
    expect(planSubAgentGuidance).toContain('reuse candidate');
    expect(planSubAgentGuidance).toContain('call sites and consumers');
    expect(planSubAgentGuidance).toContain('repository conventions');
  });

  it('requires file:line evidence and discards unevidenced sub-agent claims', () => {
    expect(planSubAgentGuidance).toContain('file:line');
    expect(planSubAgentGuidance).toContain('discard');
  });

  it('restricts the composed plan fields to substantiated findings', () => {
    expect(planSubAgentGuidance).toContain('affectedFiles');
    expect(planSubAgentGuidance).toContain('affectedFilesContext');
  });

  it('states the per-band dispatch count instead of an inline fallback', () => {
    expect(planSubAgentGuidance).not.toContain('single-repo, single-area ticket');
    expect(planSubAgentGuidance.replaceAll(/\s+/g, ' ')).toContain(
      'one wf-investigator sub-agent per high-severity risk, one shared by all medium-severity risks, and one shared by all low-severity risks',
    );
    expect(planSubAgentGuidance).not.toContain('risk-evidence-delegation-required');
    expect(planSubAgentGuidance).toContain('working hypothesis');
    expect(planSubAgentGuidance).toContain('"evidence"');
    expect(planSubAgentGuidance).toContain('A failed assumption is itself a risk');
  });

  it('limits plan sub-agents to discovery and leaves risk classification to the main agent', () => {
    expect(planSubAgentGuidance).toContain('only responsible for discovery');
    expect(planSubAgentGuidance).toContain('suggestions and recommendations');
    expect(planSubAgentGuidance).toContain('main agent must assess');
    expect(planSubAgentGuidance).toContain('classify a plan risk as an assumption');
  });

  it('asks for per-package framework evidence before the plan names a framework', () => {
    const flattened = planSubAgentGuidance.replaceAll(/\s+/g, ' ');

    expect(flattened).toContain('confirms or refutes each framework and library');
    expect(flattened).toContain('only when its evidence is confirmed');
    expect(flattened).toContain('one per workspace package');
    expect(flattened).toContain(`group the packages so at most ${maxFrameworkEvidenceSubAgents} of these sub-agents run`);
    expect(flattened).toContain('wf-investigator');
  });

  it('keeps the plan skill sub-agent cap in step with planSubAgentGuidance', () => {
    const skill = fs.readFileSync(path.join(__dirname, '../../skills/content/plan/SKILL.md'), 'utf8')
      .replaceAll(/\s+/g, ' ');
    const guidance = planSubAgentGuidance.replaceAll(/\s+/g, ' ');

    expect(guidance).toContain(`group the packages so at most ${maxFrameworkEvidenceSubAgents} of these sub-agents run`);
    expect(skill).toContain('group the packages so at most five of these sub-agents run');
  });

  it('splits risk validation into separate bullets', () => {
    const flattened = planSubAgentGuidance.replaceAll(/\s+/g, ' ');

    expect(flattened).toContain('Populate each surviving risk\'s "evidence" array');
    expect(flattened).toContain('Fold step assumptions into the band');
    expect(flattened).toContain('request an entry-point trace');
    expect(flattened).toContain('classify a plan risk as an assumption');
    expect(flattened).not.toContain('Include the evidence that bounds frequency and exposure:');
  });

  it('scopes the frequency-and-exposure request to risk-validation sub-agents', () => {
    const flattened = planSubAgentGuidance.replaceAll(/\s+/g, ' ');

    expect(flattened).toContain('Ask each risk-validation sub-agent for the evidence that bounds frequency and exposure');
    expect(flattened).not.toContain(['Ask each', 'sub-agent for the evidence'].join(' '));
  });
});

describe('planDelegationOutputCheck', () => {
  it('tells the planner not to return the plan while sub-agent results are outstanding', () => {
    const flattened = planDelegationOutputCheck.replaceAll(/\s+/g, ' ');

    expect(flattened).toContain('Do not return the plan until every sub-agent you dispatched has returned a result.');
    expect(flattened).toContain('A launch acknowledgement is not a result.');
  });

  it('asks for the missing per-band dispatches before the plan is returned', () => {
    const flattened = planDelegationOutputCheck.replaceAll(/\s+/g, ' ');

    expect(flattened).toContain('Before you return the plan');
    expect(flattened).toContain(
      'one wf-investigator sub-agent per high-severity risk, one shared by all medium-severity risks, and one shared by all low-severity risks',
    );
    expect(flattened).toContain('dispatch it now and only then return the plan');
    expect(planDelegationOutputCheck).not.toContain('risk-evidence-delegation-required');
  });
});

describe('planFileListingInstructions evidence', () => {
  it('asks for evidence and hypothesis validation on a single line', () => {
    expect(planFileListingInstructions).toContain('"evidence"');
    expect(planFileListingInstructions).toContain('Treat each candidate risk as a working hypothesis');
    expect(planFileListingInstructions.replaceAll(/\s+/g, ' ')).toContain(
      'Evidence for each risk is gathered by sub-agents as described under Sub-agent delegation',
    );
    expect(planFileListingInstructions).toContain('do not pre-discount severity by risk');
  });

  it('requires high risks to carry evidence citations and an entryPointTrace', () => {
    expect(planFileListingInstructions.replaceAll(/\s+/g, ' ')).toContain(
      'high risks require evidence citations AND an "entryPointTrace"',
    );
  });
});

describe('reviewOutputSchema evidence', () => {
  it('shows a parseable first issue carrying an evidence citation', () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    const schemaLineStart = prompt.indexOf('{"summary"');
    const schemaLineEnd = prompt.indexOf('\n', schemaLineStart);
    const parsed = JSON.parse(prompt.substring(schemaLineStart, schemaLineEnd));
    expect(typeof parsed.issues[0].evidence[0].file).toBe('string');
    expect(typeof parsed.issues[0].evidence[0].line).toBe('number');
    expect(parsed.issues[0].evidence[0].quote).toBe('return rows.find(row => row.id === id);');
    expect(codeReviewSchema.parse(parsed).issues[0].evidence).toHaveLength(1);
    expect(parsed.issues[0].quote).toBe('const user = await repository.find(id);');
    expect(prompt).toContain('Give every citation a "quote"');
    expect(prompt).toContain('Give every issue a "quote"');
    expect(prompt).toContain('Report one issue per location');
    expect(prompt).toContain('Populate each issue\'s "evidence" array');
  });

  it('embeds the evidence, graduated evidence and cross-repository rules', () => {
    expect(reviewOutputSchema).toContain(EVIDENCE_REQUIREMENT_RULE);
    expect(reviewOutputSchema).toContain(GRADUATED_EVIDENCE_RULE);
    expect(reviewOutputSchema).toContain(CROSS_REPO_CITATION_RULE);
    expect(reviewOutputSchema).toContain('Give every citation a "quote"');
    expect(reviewOutputSchema).toContain('Give every issue a "quote"');
  });
});

describe('evidence requirement for warnings and errors', () => {
  const schemaExample = () => {
    const prompt = buildReviewPrompt({ diff: 'DIFF', guidelines: [] });
    const start = prompt.indexOf('{"summary"');
    return JSON.parse(prompt.substring(start, prompt.indexOf('\n', start)));
  };

  it('states the rule in the output schema and the sub-agent guidance', () => {
    expect(EVIDENCE_REQUIREMENT_RULE).toContain('every warning or error carries at least one evidence citation');
    expect(EVIDENCE_REQUIREMENT_RULE).toContain('the line where it would live');
    expect(EVIDENCE_REQUIREMENT_RULE).toContain('Unverified assumption:');
    expect(reviewOutputSchema).toContain(EVIDENCE_REQUIREMENT_RULE);
    expect(reviewSubAgentGuidance.replaceAll(/\s+/g, ' ')).toContain(EVIDENCE_REQUIREMENT_RULE.replaceAll(/\s+/g, ' '));
  });

  it('no longer lets models omit evidence', () => {
    expect(reviewOutputSchema).not.toMatch(/omit it when/i);
  });

  it('exempts documentation findings and puts the rule on its own line', () => {
    expect(EVIDENCE_REQUIREMENT_RULE).toContain('documentation findings are exempt');
    expect(reviewOutputSchema).toContain(`\n${EVIDENCE_REQUIREMENT_RULE}\n`);
  });

  it('gives every warning or error in the example an evidence citation', () => {
    const parsed = schemaExample();
    const issues = codeReviewSchema.parse(parsed).issues;
    const blocking = issues.filter(issue => issue.severity !== 'info');

    expect(blocking.length).toBeGreaterThan(0);
    for (const issue of blocking) expect(issue.evidence?.length).toBeGreaterThan(0);
  });
});

describe('planStepPrinciples', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    'existence-check-required',
    'needle-search-required',
    'rename-target-required',
    'test-call-assertion-required',
    'tdd-red-green-labels',
    'pre-implementation-observation',
    'verification-inline-allowlist-drift',
    'terraform-fmt-scope',
  ])('names the plan-quality rule %s', ruleId => {
    expect(planStepPrinciples).toContain(ruleId);
  });

  it.each(['.claude', '.codex', '.gemini'])('keeps edits under %s/ out of steps and reports them as manual edits', dir => {
    expect(planStepPrinciples).toContain(`\`${dir}/\``);
    expect(planStepPrinciples).toContain('Keep an edit there out of `steps`');
    expect(planStepPrinciples).toContain('`Manual edit:`');
  });

  it('requires phase ownership and enforced checkpoints', () => {
    expect(planStepPrinciples).toContain('filePaths');
    expect(planStepPrinciples).toContain('require writable `filePaths`');
    expect(planStepPrinciples).toContain('exactly one phase');
    expect(planStepPrinciples).toContain('effective enforced');
  });
  it('caps plan write targets at 15 and asks for phases above that', () => {
    expect(planStepPrinciples).toContain('write at most 15');
    expect(planStepPrinciples).toContain('phases[] of 15 or fewer');
    expect(planStepPrinciples).toContain('test -f');
    expect(planStepPrinciples).toContain('Above 45');
  });
  it('plans relocations as one scripted step with existence checks', () => {
    expect(planStepPrinciples).toContain('Plan a pure relocation as one scripted step: plain `mv` for the files');
    expect(planStepPrinciples).toContain('a TypeScript-compiler script that rewrites import paths');
    expect(planStepPrinciples).toContain('Pair every create or relocate step with an enforced `test -f <path>`');
    expect(planStepPrinciples).toContain('`! test -e <old path>` check');
  });
  it('directs commands to verification.targeted and forbids hand-off steps', () => {
    expect(planStepPrinciples).toContain('verification.targeted');
    expect(planStepPrinciples).toContain('Do not write plan steps that run verification commands');
  });

  it('no longer asks for staged-state verification before handoff', () => {
    expect(planStepPrinciples).not.toContain('staged state before handoff');
  });

  it('keeps the first principle bullet intact', () => {
    expect(planStepPrinciples).toContain('Be explicit about before and after');
  });

  it('includes the failure-mode principle for guardrails and fallbacks', () => {
    expect(planStepPrinciples).toContain('empty or failed input');
  });

  it('instructs the planner to attach an intent only to literal-prescribing steps', () => {
    expect(planStepPrinciples).toContain('`intent`');
    expect(planStepPrinciples).toContain('only when the step prescribes a literal');
    expect(planStepPrinciples).toContain('(a call chain, signature, regex, or test name)');
    expect(planStepPrinciples).toContain('checkable from the diff');
    expect(planStepPrinciples).toContain('`description`');
    expect(planStepPrinciples).toContain('Omit `intent` for every other step');
    expect(planStepPrinciples).not.toContain('stepIntents');
  });

  it('instructs the planner to consolidate related state into a single data structure', () => {
    expect(planStepPrinciples).toContain('consolidate');
    expect(planStepPrinciples).toContain('impossible states');
    expect(planStepPrinciples).toContain('concrete justification');
  });

  it('requires a call assertion for mocked collaborators', () => {
    expect(planStepPrinciples).toContain(
      '   - Each test step states its observable assertion; when a collaborator is mocked, also assert after the act\n'
      + '     step that it was called and with what arguments (extends the strongest-viable-positive-check rule above).'
    );
  });

  it('treats cited duplicates as examples and migrates or names every copy found', () => {
    expect(planStepPrinciples).toContain('read the cited lines as examples, not the full set');
    expect(planStepPrinciples).toContain('search the whole repository for the same body');
    expect(planStepPrinciples).toContain('name it in the\n     extraction step with the reason it is left alone');
  });

  it('says all blocking violations share one repair retry and size rules cannot be waived', () => {
    expect(planStepPrinciples).toContain('share one repair retry');
    expect(planStepPrinciples).toContain('size rules cannot be waived');
    expect(planStepPrinciples).not.toContain('when a step trips them');
  });

  it.each([
    "step 'Remove `OLD_FLAG` from src/a.ts' paired with\n       the entry \"bash -c '! git grep -I -i -q -F OLD_FLAG'\"",
    'Rename `Old` to `New` in path',
    "'Write src/a.spec.ts using\n       `jest.fn` for the client, with the client asserted called after the act step, arguments read from\n"
    + "       `mock.calls`'",
    'needle-search-required',
    'rename-target-required',
    'test-call-assertion-required',
    'shell-unsafe-verification-command',
    'impossible-early-exit',
    'pre-implementation-observation',
    'verification-inline-allowlist-drift',
    'terraform-fmt-scope',
    'existence-check-required',
  ])('teaches the passing wording: %s', wording => {
    expect(planStepPrinciples).toContain(wording);
  });

  it.each([
    '`stepIndices` are 0-based',
    'each written path in exactly one phase',
    'character for character',
    'list every matching file in `affectedFiles`',
    "`! git grep -F -q 'literal'`",
    '(`test -d` for a directory)',
    'in single quotes',
    'falsifiable',
  ])('states the plan-quality constraint: %s', constraint => {
    expect(planStepPrinciples).toContain(constraint);
  });
});

describe('planStepPrinciples taught wording against plan-quality rules', () => {
  const needleEntry = (term: string) => ({
    id: `no-${term.toLowerCase()}`,
    run: `bash -c '! git grep -I -i -q -F ${term}'`,
    policy: 'enforced',
    reason: `${term} no longer appears`,
  });
  const ruleIdsFor = (description: string, targeted: unknown[]) =>
    validatePlanQuality({ plan: { steps: [{ description }], verification: { targeted } } as never })
      .map(violation => violation.ruleId);

  it('flags a backticked rename step that lacks a needle entry for the old term', () => {
    expect(ruleIdsFor('Rename `Old` to `New` in src/a.ts', [])).toContain('needle-search-required');
  });

  it.each([
    ['Remove `OLD_FLAG` from src/a.ts', 'OLD_FLAG'],
    ['Rename `Old` to `New` in src/a.ts', 'Old'],
  ])('passes the taught step "%s" with its needle entry', (description, term) => {
    expect(ruleIdsFor(description, [needleEntry(term)])).toEqual([]);
  });

  it('tells the planner a backticked rename also needs the needle entry', () => {
    expect(planStepPrinciples).toContain('a removal or rename step naming a backticked term');
  });
});

describe('buildQualityRetryFeedback', () => {
  it('returns an empty string for no messages', () => {
    expect(buildQualityRetryFeedback([])).toBe('');
  });

  it('lists every message under the rejected-reasons header without the repeat-wording sentence', () => {
    const feedback = buildQualityRetryFeedback(['a', 'b']);
    expect(feedback).toContain('Previous plan attempt was rejected for these exact reasons:\na\nb');
    expect(feedback).toContain('Regenerate the full plan and fix every listed problem.');
    expect(feedback).not.toContain('Do not repeat any rejected step wording');
  });
});

describe('buildPlanReferenceExample', () => {
  it('writes its rename step with backticked terms so the needle rule checks it', () => {
    const plan = JSON.parse(buildPlanReferenceExample('fix', 'repo-a', 'yarn'));
    expect(plan.steps[1].description).toBe('Rename `LegacyGuard` to `SharedAuthGuard` in repo-a/src/auth/guard.ts');
  });

  it('passes the three planner quality rules it teaches', () => {
    const plan = JSON.parse(buildPlanReferenceExample('fix', 'repo-a', 'yarn'));
    const ruleIds = validatePlanQuality({ plan }).map(violation => violation.ruleId);
    expect(ruleIds).not.toContain('needle-search-required');
    expect(ruleIds).not.toContain('rename-target-required');
    expect(ruleIds).not.toContain('test-call-assertion-required');
  });

  it('passes every plan-quality rule', () => {
    const testInfra: TestInfraContext = {
      primary: 'node',
      ecosystems: [
        {
          ecosystem: 'node',
          nodeVersionMajor: 22,
          hasNodeTest: true,
          frameworks: ['jest'],
          scripts: { test: 'jest', 'test:manual': 'ts-node -r tsconfig-paths/register run-manual-test.ts' },
          allScriptNames: ['test', 'test:manual'],
          testPatterns: {
            fileSuffix: '.spec',
            mockPrefix: 'mock',
            mockFactoryPrefix: 'createMock',
            describeStyle: 'flat',
            helperPaths: [],
            mockCleanup: { namespace: 'jest', method: 'restoreAllMocks' },
            diSetupPattern: 'testing-module',
            errorHandlerExits: true,
          },
        },
      ],
    };
    const plan = JSON.parse(buildPlanReferenceExample('fix', 'repo-a', 'yarn'));

    const violations = validatePlanQuality({ plan, affectedRepositories: ['repo-a'], packageManager: 'yarn', testInfra });

    expect(violations).toEqual([]);
  });
});

describe('formatUiDesignScreenshotsPlanPromptSection', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns empty string for empty paths array', () => {
    expect(formatUiDesignScreenshotsPlanPromptSection([])).toBe('');
  });

  it('lists basenames and includes injection note', () => {
    const result = formatUiDesignScreenshotsPlanPromptSection(['/abs/path/design.png']);
    expect(result).toContain('design.png');
    expect(result).toContain('accompany this prompt call');
  });

  it('includes all basenames when multiple paths provided', () => {
    const result = formatUiDesignScreenshotsPlanPromptSection(['/a/header.png', '/b/footer.jpg']);
    expect(result).toContain('header.png');
    expect(result).toContain('footer.jpg');
  });
});

describe('formatUiDesignScreenshotPathsPromptSection', () => {
  it('returns empty string for empty paths array', () => {
    expect(formatUiDesignScreenshotPathsPromptSection([])).toBe('');
  });

  it('lists full paths and instructs the agent to open every screenshot', () => {
    const result = formatUiDesignScreenshotPathsPromptSection(['/designs/a.png', '/designs/b.jpg']);
    expect(result).toContain('Design screenshots (accessible via filesystem):');
    expect(result).toContain('- /designs/a.png');
    expect(result).toContain('- /designs/b.jpg');
    expect(result).toContain('Open every screenshot listed above');
  });
});

describe('buildUiDesignComplianceSystemPromptSection', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns empty string when both arrays are empty', () => {
    expect(buildUiDesignComplianceSystemPromptSection({ figmaLinks: [], uiDesignScreenshots: [] })).toBe('');
  });

  it('returns empty string when both are omitted', () => {
    expect(buildUiDesignComplianceSystemPromptSection({})).toBe('');
  });

  it('returns compliance block when figmaLinks present', () => {
    const result = buildUiDesignComplianceSystemPromptSection({ figmaLinks: ['https://figma.com/x'] });
    expect(result).toContain('UI design compliance');
  });

  it('returns compliance block when uiDesignScreenshots present', () => {
    const result = buildUiDesignComplianceSystemPromptSection({ uiDesignScreenshots: ['/a/b.png'] });
    expect(result).toContain('UI design compliance');
  });
});

describe('planFileListingInstructions unverified assumptions', () => {
  it('reports unverifiable assumptions as risks with a description marker', () => {
    expect(planFileListingInstructions).toContain('cannot be confirmed or refuted from the code');
    expect(planFileListingInstructions).toContain('start the risk\'s "description" with `Unverified assumption:`');
    expect(planFileListingInstructions).toContain('always give such a risk an explicit "risk" value');
    expect(planFileListingInstructions).toContain('whose failure would break a step');
  });

  it('states the three outcomes', () => {
    expect(planFileListingInstructions).toContain('confirmed with file:line evidence is not a risk');
    expect(planFileListingInstructions).toContain('refuted by the code is reported as a risk');
    expect(planFileListingInstructions).toContain('that the code refutes or that cannot be confirmed is discarded');
  });

  it('asks sub-agents for frequency and exposure evidence', () => {
    expect(planSubAgentGuidance).toContain('call sites traced, consumers found, and tests covering them');
    expect(planSubAgentGuidance).toContain('discard');
    expect(planSubAgentGuidance).toContain('working hypothesis');
  });
});

describe('planFileListingInstructions', () => {
  it('asks for risk severity and does not ask the model to estimate complexity', () => {
    expect(planFileListingInstructions).toContain('"severity" (impact: low/medium/high)');
    expect(planFileListingInstructions).toContain('"risk" (0 to 1 probability');
    expect(planFileListingInstructions).toContain('do not pre-discount severity by risk');
    expect(planFileListingInstructions).toContain('do not estimate complexity yourself');
    expect(planFileListingInstructions).toContain(
      '"risk" (0 to 1 probability that the hazard actually occurs if the plan is carried out as written'
    );
    expect(planFileListingInstructions).toContain('how often the affected path is exercised');
    expect(planFileListingInstructions).toContain('feature gating would contain it');
    expect(planFileListingInstructions).toContain('call sites and consumers you traced');
    expect(planFileListingInstructions).toContain('<= 0.3');
    expect(planFileListingInstructions).toContain('many dependents on a common path');
    expect(planFileListingInstructions).not.toContain('Estimated complexity');
  });
});

describe('generated naming guidance', () => {
  it('asks the planner to match sibling naming and update references to the old name', () => {
    expect(planStepPrinciples).toContain(generatedNamingGuidance);
    expect(generatedNamingGuidance).toContain('neighbouring files');
    expect(generatedNamingGuidance).toContain('journals, indexes, READMEs');
  });
});

describe('needle search rules', () => {
  afterEach(() => jest.restoreAllMocks());

  it('explains optional checkpoints and incomplete inspection', () => {
    expect(planStepPrinciples).toContain('optional checkpoint commands');
    expect(planStepPrinciples).toContain('effective enforced');
    expect(planStepPrinciples).toContain('inspection is incomplete');
    expect(planStepPrinciples).toContain('inspection is incomplete, not successful');
    expect(planStepPrinciples).toContain("bash -c '! git grep -I -i -q -F OLD_FLAG'");
  });
  it('puts the case-insensitive whole-repository search rule and .gitignore note in the planner prompt', () => {
    expect(planStepPrinciples).toContain(implementerSearchRule);
    expect(planStepPrinciples).toContain('git grep --no-index');
    expect(implementerSearchRule).toContain('case-insensitive');
    expect(implementerSearchRule).toContain('whole repository');
  });

  it('names the given search tool in the delete-orphan rule', () => {
    expect(implementerDeleteOrphanRule('Grep')).toContain('use Grep to check');
    expect(implementerDeleteOrphanRule('Grep')).toContain('delete it rather than leaving an orphaned module');
  });

  it('lists to-delete in the planner file listing instructions', () => {
    expect(planFileListingInstructions).toContain('"to-delete"');
  });

  it('keeps the reminder sentence case-insensitive and repo-wide', () => {
    expect(needleSearchReminder).toContain('case-insensitively across the whole repository');
  });
});

describe('planChangePrinciple', () => {
  it('treats the remaining copies of an extracted helper as part of the change or an explicit deferral', () => {
    expect(planChangePrinciple).toContain('scoped to the ticket');
    expect(planChangePrinciple).toContain('When a step extracts a helper, every remaining inline copy is migrated or deferred by name');
  });
});
