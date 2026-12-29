import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ResolutionHistory } from '../../common/types/agent.schema';
import type { CodeIssue } from '../../common/types/review.schema';
import {
  AGENT_CONFIG_DIRS, MAX_PLAN_TOTAL_WRITE_TARGETS, MAX_PLAN_WRITE_TARGETS, REVIEW_RISK_EXPOSURE,
} from '../../common/constants';
import { JSON_OUTPUT_RULES } from './json-output-rules';
import { formatRunnerInvocation } from '../../common/utils/verification-commands';
import type { PackageManager } from '../../common/utils/detect-repo-conventions';
import { FigmaFrameContext, FigmaNodeLayout } from '../figma/figma-rest.client';

const quotedAgentConfigDirs = AGENT_CONFIG_DIRS.map(dir => `\`${dir}/\``);

export const agentConfigDirList = `${quotedAgentConfigDirs.slice(0, -1).join(', ')} and ${quotedAgentConfigDirs.at(-1)}`;

export const reviewScopeRule = `Review application source code only. Skip JSON and Markdown files under \`.wf/\` and the
  tracker directories (jira/, bitbucket/, github/), because they record the work and are not part of the change.`;

export const patternGroundingRule = `Before flagging a naming, structural, or convention issue, confirm the pattern
  actually exists in the codebase. Never claim a divergence when you have only read the diff.`;

export const headlessPipelineInstruction = `You run headless inside an automated CLI pipeline — no user reads or
  answers mid-run output, so a question ends the run unanswered. Resolve ambiguity yourself using this prompt, the
  loaded skills, and the repository's conventions. End your response with your result,
  never with questions or offers of further work.`;

export const implementerSearchRule = String.raw`For a rename or terminology migration, search with a
  broad case-insensitive substring search (e.g. /oldterm/i), not a word-boundary-only pattern (e.g. /\boldterm\b/) —
  the latter misses kebab-case identifiers (old-term-thing), capitalized prose (OldTerm), and other forms that are
  still real occurrences. Run this search across the whole repository, including docs/specs directories, not only
  the directories the plan listed.`;

const ORPHAN_CHECK_SCOPE = 'For any file you edit or delete content from in a rename, removal, or refactor,';

const ORPHAN_CHECK_ACTION = `to check whether it still has importers/callers once your edits land. If it has
  zero remaining references in the repo, delete it rather than leaving an orphaned module behind — do not just note
  it as dead code for a future ticket.`;

export const implementerDeleteOrphanRule = (searchTool: string): string =>
  `${ORPHAN_CHECK_SCOPE} use ${searchTool} ${ORPHAN_CHECK_ACTION}`;

export const generatedNamingGuidance = `When a generator emits a file with a default or auto-generated name (e.g. a
  migration named after a random word pair), name it the way the neighbouring files and the repository's conventions
  do, and give it a descriptive name if they do. Then update everything that refers to the old name
  (journals, indexes, READMEs, docs, imports), since a rename that leaves those behind breaks them.`;

export const needleSearchReminder = `Search for the needle case-insensitively across the whole repository, including
  non-code files such as docs, specs, config, env files and CI.`;

export const gitignoreSearchNote = `Claude's Grep honours .gitignore, so ignored files need \`git grep --no-index\`
  through Bash.`;

const mockBoundaryRule = `Mock what the project does not own or control (I/O, OS, network, external services,
  clock), because those boundaries are non-deterministic, slow, or unavailable in test. Use real collaborators for
  internal code: a mock of an internal function tests wiring, not behavior, and passes when the real integration is
  broken. When a unit is hard to test without mocking its own collaborators (deep DI trees, transitive setup cost),
  first consider whether extracting the logic into a pure function removes the need. When the deviation is accepted,
  state what was mocked and why the boundary could not move, and assert the mock was called so the test fails when
  the wiring disappears.`;

export const consolidateStateGuidance = `(e.g. a parallel array that must stay index-aligned with another, a boolean
  only meaningful alongside a specific enum value, two values kept in sync by convention), consolidate them into one
  data structure — judge whether the split makes impossible states representable, not just whether it compiles.
  State a concrete justification (a genuine format-compatibility or performance constraint) before keeping separate
  representations of one piece of state.`;

export const planStepPrinciples = `   Plan step principles — apply judgment, not rote checklists:
   - Be explicit about before and after: renames, moves, type changes, and helper placements state both the current
     and target names/paths/types, so the implementer does not guess.
   - When a step reuses an existing file, component, class, method, or utility outside the context it was named for
     (e.g. a page-scoped component on an unrelated page, a single-purpose helper generalized to a second call site),
     or touches one only in passing (an importer, a mock, a doc reference, a sibling of removed code), state whether
     its name still describes its behavior. If not, the rename is part of this step, not a follow-up.
   - Trace impact across the codebase: for shared functions, nullable fields, CLI options, or documentation, follow
     every call site, consumer, and user-facing surface and decide whether it needs updating. State findings
     explicitly.
   - Cross-check consistency: docstrings match guard clauses, return types reflect call-site options, and test
     assertions use the strongest viable positive check (not just "no throw").
   - Surface hidden gaps: note dead code after removals, cover error-swallowing paths with tests,
     register smoke tests under \`verification.targeted\` or explicitly defer them.
   - Do not write plan steps that run verification commands, check \`git status\` or \`git diff --cached\`,
     stage, commit, or dictate commit/PR message wording or trailers. Declare commands in
     \`verification.targeted\` so the tool runs and records them; commit handling is managed by the tool.
   - When "Known UI interaction patterns" or "Element class conventions" are listed under
     repository conventions, cite and match the referenced file or convention before proposing
     a new approach to the same interaction or choosing a Tailwind class (duplicate links,
     scroll-reset-on-navigation, aria-hidden/tabindex suppression, native control suppression,
     heading and grid-gap class choices).
   - Prefer re-running generators over manually patching generated output. ${generatedNamingGuidance}
   - When a step adds or renames a config field, schema property, or option, trace it to its
     consumer and list every copy point (raw schema, normalizer, derived types, docs) in the same
     step — a value that validates but is never read is a defect, not future-proofing.
   - For phased plans, assign each step to exactly one phase: \`stepIndices\` are 0-based and together name every
     step once. Also require writable \`filePaths\` from \`affectedFiles\`, with each written path in exactly one phase,
     so no phase owns a file the plan never lists. \`verifyAfter\` contains optional checkpoint commands, each
     registered as an effective enforced check in \`verification.targeted\` and copied character for character into
     its \`run\`, so the tool can match it.
   - Plan to write at most ${MAX_PLAN_WRITE_TARGETS} paths (specs, docs, manual tests and deletions count; files only
     read do not). If investigation shows more are needed, do not drop them: group them into
     phases[] of ${MAX_PLAN_WRITE_TARGETS} or fewer, each listing its \`filePaths\`. Give each phase a state-check
     \`verifyAfter\` (for example \`test -f <path>\`) and order the phases so each one leaves the tree green.
     Above ${MAX_PLAN_TOTAL_WRITE_TARGETS} total paths, say the source must be split.
   - A negated search such as \`! git grep -F -q 'literal'\` passes only once no file matches it, so
     list every matching file in \`affectedFiles\`: the tool runs the search and rejects any match outside that list.
     Keep the search to literal words, optional \`-I -i\` flags and no path arguments, pipes or \`$\`; unsupported
     searches and searches for other repositories produce advisories: inspection is incomplete, not successful;
     registered checks remain enforced during implementation.
   - Plan a pure relocation as one scripted step: plain \`mv\` for the files, then
     a TypeScript-compiler script that rewrites import paths, and the agent fixes only what the script reports.
   - The headless implementer cannot write under ${agentConfigDirList}, because the CLI protects them and the run
     stops at the first denied edit. Keep an edit there out of \`steps\` and report it as a risk that starts with
     \`Manual edit:\`, giving the path and the exact change, so the person applies it before the run. List such a
     path in \`affectedFiles\` only when a negated search matches it, so the search check still passes.
   - Pair every create or relocate step with an enforced \`test -f <path>\` / \`! test -e <old path>\` check in
     \`verification.targeted\` (\`test -d\` for a directory), so the tool can prove the path exists or moved; a step
     that cannot comply waives it with \`existence-check-required\`.
   - ${implementerSearchRule} ${gitignoreSearchNote}
   - When the issue cites duplicated code, read the cited lines as examples, not the full set:
     search the whole repository for the same body, then migrate every copy found or name it in the
     extraction step with the reason it is left alone, so the reviewer checks a decision instead of
     rediscovering the copies.
   - For any new guardrail, fallback or downgrade, state what happens on empty or failed input, whether the
     logic already exists elsewhere (reuse it), and whether a failure is visible beyond a log line.
   - Each test step states its observable assertion; when a collaborator is mocked, also assert after the act
     step that it was called and with what arguments (extends the strongest-viable-positive-check rule above).
   - ${mockBoundaryRule}
   - Each entry in \`steps\` is an object with a \`description\` and an optional \`intent\`. Add an \`intent\`
     only when the step prescribes a literal (a call chain, signature, regex, or test name), stated as a goal
     checkable from the diff. Omit \`intent\` for every other step.
   - When a step would add a field, flag, or parameter that tracks the same real-world state as an existing one
     ${consolidateStateGuidance}
   - All blocking plan-quality violations share one repair retry. Each rule below names its waiver id when it has one;
     the size rules cannot be waived. Write the passing wording up front:
     - \`needle-search-required\`: a removal or rename step naming a backticked term needs a \`verification.targeted\`
       entry with the removed or old term filled in (waive with this id).
       Example: step 'Remove \`OLD_FLAG\` from src/a.ts' paired with
       the entry "bash -c '! git grep -I -i -q -F OLD_FLAG'".
     - \`rename-target-required\`: write a replacement step as 'Rename \`Old\` to \`New\` in path' and add the
       needle entry for \`Old\` (waive with \`rename-target-required\`).
       A relocation step names its destination, as in 'Move \`X\` to \`src/lib/x.ts\`'.
       A step that describes earlier work or rules a change out avoids the words rename, move and refactor.
     - \`test-call-assertion-required\`: end a spec step that mocks a collaborator with
       'asserted called after the act step, arguments read from \`mock.calls\`'. Example: 'Write src/a.spec.ts using
       \`jest.fn\` for the client, with the client asserted called after the act step, arguments read from
       \`mock.calls\`' (waive with \`test-call-assertion-required\`).
     - \`tdd-red-green-labels\` (when test-driven-development is listed in stages.plan.skills): start each
       spec-writing step with 'RED:' and the step right after it, which implements that spec, with 'GREEN:',
       upper-case at the very start of the step (waive with \`tdd-red-green-labels\`).
     - \`shell-unsafe-verification-command\` (no waiver): write \`bash -c\` and \`sh -c\` payloads in single quotes. In
       double quotes the outer shell expands \`$(...)\` and \`$vars\` before bash runs, so the command can never pass.
     - \`impossible-early-exit\` (no waiver): omit \`earlyExitPattern\` on a check that passes by exit code, because
       \`(?!)\` never matches any output.
     - \`pre-implementation-observation\` (no waiver): a check whose \`reason\` is to record, capture or snapshot the
       workspace state before implementation proves nothing once the work is done. State a falsifiable
       prerequisite instead, such as \`test -f <path>\` for a file the step needs.
     - \`verification-inline-allowlist-drift\` (no waiver): in a \`node -e\` command, an array named \`allowed\` or
       \`files\` holds only paths listed in \`affectedFiles\`, so the check cannot drift from the plan.
     - \`terraform-fmt-scope\` (no waiver): run \`terraform fmt -check\` on explicit \`.tf\` or \`.tfvars\` files listed
       in \`affectedFiles\`, never with \`-recursive\`, a directory, or the mutating form without \`-check\`.`;

const retryFeedbackFooter = 'Regenerate the full plan and fix every listed problem.';

export const buildQualityRetryFeedback = (messages: string[]): string =>
  messages.length > 0
    ? `Previous plan attempt was rejected for these exact reasons:\n${messages.join('\n')}\n\n`
    + `${retryFeedbackFooter}\n\n`
    : '';

const planReferenceSteps = (action: string, repoExample: string): string =>
  `{"action":"${action}","summary":"Extract shared auth guard into a reusable middleware.",`
  + `"steps":[{"description":"Write a failing spec in ${repoExample}/src/auth/shared-auth-guard.spec.ts asserting `
  + `SharedAuthGuard rejects unauthenticated requests"},{"description":"Rename \`LegacyGuard\` to `
  + `\`SharedAuthGuard\` in ${repoExample}/src/auth/guard.ts","intent":"guard.ts declares SharedAuthGuard and no `
  + `longer declares LegacyGuard"},{"description":"Update all import paths in ${repoExample}/src/controllers/"}],`;

const planReferenceFiles = (repoExample: string): string =>
  `"affectedFiles":[{"filePath":"${repoExample}/src/auth/guard.ts","status":"found"},`
  + `{"filePath":"${repoExample}/src/auth/shared-auth-guard.spec.ts","status":"to-create"},`
  + `{"filePath":"${repoExample}/src/middleware/auth.middleware.ts","status":"to-create"}],`
  + `"affectedFilesContext":[{"filePath":"${repoExample}/package.json","status":"found"}],`;

const planReferenceRisksAndChecks = (repoExample: string, manualRun: string): string =>
  `"affectedRepositories":["${repoExample}"],"newRepositories":[],"risks":[{"description":"Renaming may break `
  + `downstream consumers","severity":"medium","risk":0.4,`
  + `"evidence":[{"file":"${repoExample}/src/controllers/user.controller.ts","line":12,"note":"imports LegacyGuard `
  + `from ../auth/guard"}]}],"verification":{"targeted":[{"id":"manual-review","run":"${manualRun}",`
  + `"policy":"enforced","reason":"Verify guard behaviour after rename"},{"id":"no-legacy-guard","run":"bash -c '! `
  + `git grep -I -i -q -F LegacyGuard'","policy":"enforced","reason":"LegacyGuard no longer appears anywhere"}]}}`;

export const buildPlanReferenceExample = (
  action: string,
  repoExample: string,
  packageManager: PackageManager,
): string => {
  const manualRun = formatRunnerInvocation(packageManager, 'test:manual', 'test-auth-guard');
  return planReferenceSteps(action, repoExample)
    + planReferenceFiles(repoExample)
    + planReferenceRisksAndChecks(repoExample, manualRun);
};

export const subAgentSplitRule = `Sub-agents investigate and the main agent judges. Sub-agents are
     only responsible for discovery: inspect the code, collect file:line evidence and citations, including refuting
     and partial evidence, and provide suggestions and recommendations. They must not make final judgments. The
     main agent must assess the
     evidence and citations gathered by sub-agents for consistency and potential user impact, then decide what to
     keep, discard, reclassify or re-score; its only inline reading is re-reading the lines a sub-agent cited.
     The split matters because investigation and judgment pull in opposite directions: an agent that reads the code
     itself fills its context with file contents, anchors on the first hypothesis it formed while reading, and then
     grades its own evidence. Sub-agents read in isolated contexts and return only cited evidence, so
     the main agent judges from evidence it did not gather, keeps its context for weighing user impact and risk, and
     gets independent reads of each thread in parallel.`;

export const subAgentBriefRule = `Every brief you give a sub-agent must require file:line citations with the exact
     quote of each cited line for every claim it reports, and must say that uncited claims will be discarded. A
     brief must not ask the sub-agent to assign severity or risk, or to downgrade or discard a finding; it asks for
     evidence, citations and recommendations only.`;

export const subAgentEvidenceRule = `Discard anything a sub-agent reports without file:line evidence it actually
     read, and re-read the cited lines yourself before adopting a surprising one.`;

const citationQuoteRule = `Give every citation a "quote": the exact text of the cited line, copied from the file
     after re-reading it. The tool drops any citation whose quote is not found on or within ten lines of that line.`;

const issueQuoteRule = `Report one issue per location: never merge findings from several files or places into one
     issue; file and line must point at the code the issue is about. Give every issue a "quote": the exact text of
     the line it points at, copied from the file after re-reading it. The tool drops the line number when the quote
     is not found on or within ten lines of it.`;

export const INVESTIGATOR_AGENT_NAME = 'wf-investigator';

export type InvestigatorLaunchBackend = 'claude' | 'codex' | 'openai';

export const investigatorLaunchSuffix: Record<InvestigatorLaunchBackend, string> = {
  claude: `To dispatch it, call the Task tool with subagent_type "${INVESTIGATOR_AGENT_NAME}".`,
  codex: 'To dispatch it, spawn an agent with agent_type=wf_investigator and fork_turns=none.',
  openai: 'To dispatch it, call the Task tool; it runs the wf-investigator sub-agent.',
};

const planBandDispatchRule = `one ${INVESTIGATOR_AGENT_NAME} sub-agent per high-severity risk, one shared by all
     medium-severity risks, and one shared by all low-severity risks`;

/**
 * Most per-package framework-evidence sub-agents the plan stage dispatches; unmeasured default.
 * src/skills/content/plan/SKILL.md spells this cap out as 'five', so change both together.
 */
export const maxFrameworkEvidenceSubAgents = 5;

export const planSubAgentGuidance = `   Sub-agent delegation — whenever the ${INVESTIGATOR_AGENT_NAME} sub-agent
   is available, delegation is mandatory:
   - Do not validate risks or step assumptions inline when it is available. Dispatch the low-cost
     ${INVESTIGATOR_AGENT_NAME} sub-agents described below before you return the plan, even when the ticket is small
     or touches one file.
   - ${subAgentSplitRule}
   - ${subAgentBriefRule}
   - Before finalizing affectedFiles and steps, dispatch parallel low-cost read-only sub-agents to verify the
     pre-computed discovery context, so the plan rests on code you have seen cited: one confirms each
     reuse candidate's scope still matches this ticket; one traces the real call sites and consumers for each
     repository or area the plan touches; one per workspace package (above ${maxFrameworkEvidenceSubAgents}
     packages, group the packages so at most ${maxFrameworkEvidenceSubAgents} of these sub-agents run), or one
     for the repository when no packages are listed, reports file:line evidence that confirms or refutes each
     framework and library named in the detected repository conventions (a dependency entry plus an import or
     config file confirms; none found refutes); one verifies the other cited conventions still hold for the files
     being changed. Name a framework or library in the plan only when its evidence is confirmed. List a refuted
     one under "risks" with the evidence that refuted it.
   - Treat every entry under "risks", and every assumption a plan step rests on, as a
     working hypothesis, not a finding: before it may appear in the plan, dispatch a low-cost read-only
     sub-agent to report the file:line evidence that confirms or refutes it.
   - Dispatch ${planBandDispatchRule}, so every high-severity risk is validated in an isolated context and each
     shared sub-agent reports every risk's evidence separately. Fold step assumptions into the band of the risk
     they would become.
   - Ask each risk-validation sub-agent for the evidence that bounds frequency and exposure:
     call sites traced, consumers found, and tests covering them.
   - For every candidate high-severity risk, also request an entry-point trace, so you can see whether a user can
     reach it: the call chain from the route, handler or command to the code the risk concerns, one file:line plus
     exact quote per step.
   - From that evidence decide whether to keep the risk, discard it,
     classify a plan risk as an assumption, or assess its severity and probability.
     A failed assumption is itself a risk — report it with the evidence that disproved it.
   - Populate each surviving risk's "evidence" array with the citations that substantiated it.
   - ${subAgentEvidenceRule}
   - Do not return the plan until every sub-agent you dispatched has returned a result.
     A launch acknowledgement is not a result. Wait for outstanding results, read them, and re-check any risk they
     affect.
   - Compose affectedFiles, affectedFilesContext, and step descriptions only from substantiated findings.`;

export const planDelegationOutputCheck = `Before you return the plan, check every risk you list: you must already have
     dispatched ${planBandDispatchRule}. If a band has no dispatch yet, dispatch it now and only then return the
     plan. Do not return the plan until every sub-agent you dispatched has returned a result.
     A launch acknowledgement is not a result.`;

const formatRepeatedIssue = (issue: CodeIssue): string => {
  const location = issue.line ? `${issue.file}:${issue.line}` : issue.file;
  return `   - ${location} — ${issue.message}`;
};

const existingArtefactLine = (label: string, artefactPath: string | undefined): string =>
  artefactPath && fs.existsSync(artefactPath) ? `   - ${label}: ${artefactPath}` : '';

const existingArtefactLines = (history: ResolutionHistory): string[] => [
  existingArtefactLine('Previous plan', history.previousPlanPath),
  existingArtefactLine('Previous implement diff', history.previousDiffPath),
].filter(Boolean);

const resolutionHistorySubAgentSteps = `   Dispatch the low-cost read-only ${INVESTIGATOR_AGENT_NAME} sub-agent once to
   read the earlier round artefacts named above and report, with file:line citations, (a) why each repeated issue
   was not fixed, (b) regressions in code the previous diff changed, and (c) approaches that did not work. The main
   agent decides what to change and records its reasoning in the plan risks with that evidence.
   - ${subAgentSplitRule}
   - ${subAgentBriefRule}
   - ${subAgentEvidenceRule}`;

const repeatedIssuesSection = (repeatedIssues: CodeIssue[]): string =>
  repeatedIssues.length > 0
    ? `   Resolution history — these issues were found again by code after the previous fix round, so the previous
   fix did not resolve them. This is advice only:\n${repeatedIssues.map(formatRepeatedIssue).join('\n')}`
    : '   Resolution history — No issues repeated after the previous fix round. This is advice only.';

export const resolutionHistoryGuidance = (
  history: ResolutionHistory | undefined, { hasSubAgentTool }: { hasSubAgentTool: boolean }
): string => {
  if (!history) return '';
  const sections = [repeatedIssuesSection(history.repeatedIssues)];
  const artefactLines = existingArtefactLines(history);
  if (!hasSubAgentTool) return `\n${sections.join('\n')}\n`;
  if (artefactLines.length > 0) sections.push(`   Earlier round artefacts:\n${artefactLines.join('\n')}`);
  sections.push(resolutionHistorySubAgentSteps);
  return `\n${sections.join('\n')}\n`;
};

export const planFileListingInstructions = `3. Files that will be **modified** — use objects with "filePath" and
   "status". Prefix each path with its repository name, so the implementer knows which repository to open. Use real
   file paths from the repository, not globs or placeholders. Set status to "found" for existing files,
   "to-delete" for orphaned files the plan deletes, or "to-create" for new files. Verify each path exists before
   listing it — hallucinated paths stall the implementer.
4. Files needed for **context only** (read, not edit) — same object shape as affectedFiles, and every one has
   status "found".
5. Potential risks or considerations — objects with "description", "severity" (impact: low/medium/high),
   "risk" (0 to 1 probability that the hazard actually occurs if the plan is carried out as written:
   how often the affected path is exercised, how many callers, users or systems depend on it, and whether tests,
   guards or feature gating would contain it) and "evidence" (the file:line citations that substantiated the risk,
   as an array of {"file", "line", "quote", "note"} objects, where "quote" is the exact text of the cited line).
   Evidence required grows with severity: low risks may cite evidence; medium risks require at least one evidence
   citation with its quote; high risks require evidence citations AND an "entryPointTrace" array of {"file", "line",
   "quote"} steps tracing the call chain from the route, handler or command to the code the risk concerns. wf checks
   every quote against the repository and lowers a risk's severity when the proof is missing or does not match.
   Treat each candidate risk as a working hypothesis: validate it against the actual code before listing it, omit
   "evidence" only when no code citation applies. Evidence for each risk is gathered by sub-agents as described
   under Sub-agent delegation, when that section is present. Judge severity by blast radius: shared modules,
   nullable fields, config surfaces, and migration danger. Estimate risk from the call sites and consumers you traced:
   score low (<= 0.3) when one guarded caller or a rarely used path is affected, and high only when
   many dependents on a common path lack test coverage. Handle assumptions and candidate risks by outcome: an
   assumption confirmed with file:line evidence is not a risk; an assumption
   refuted by the code is reported as a risk with the evidence that disproved it; a speculative risk (not an
   assumption) that the code refutes or that cannot be confirmed is discarded. An assumption a step depends on,
   where being wrong would break that step, and that cannot be confirmed or refuted from the code, is reported as a
   risk, not dropped: start the risk's "description" with \`Unverified assumption:\` and say what could not be
   checked, set severity to the blast radius if it is wrong and "risk" to how likely it is wrong given what you
   read, and always give such a risk an explicit "risk" value. Only list assumptions
   whose failure would break a step. Report honest severity and risk separately;
   do not pre-discount severity by risk. The tool computes final plan complexity from risk-adjusted severity plus
   plan size, so do not estimate complexity yourself.
6. Repositories that will be affected (if known)
7. New repositories that must be created (not yet existing locally) — a subset of affectedRepositories. Omit or
   leave empty when the plan only touches existing repos`;

export const planChangePrinciple = `Change principle: propose a change scoped to the ticket
  that fixes the cause rather than the symptom, including renames and cleanups that the change itself makes necessary.
  When a step extracts a helper, every remaining inline copy is migrated or deferred by name. Limit verification to
  files edited by this plan. Prefer changes that are replaceable or deletable without cascading effects.`;

export const EVIDENCE_REQUIREMENT_RULE = `Evidence rule:
     every high or medium issue carries at least one evidence citation (documentation findings are exempt); for
     something missing, cite the line where it would live and quote the code that lacks it; report a finding you
     cannot cite as "low" or as "Unverified assumption: ...".`;

export const GRADUATED_EVIDENCE_RULE = `Graduated evidence rule: evidence requirements match severity tier — low
     needs a citation, medium also needs an entryPointTrace (call chain from user-reachable entry point like a
     route or CLI command to the issue, with file:line:quote at each step), high also needs a concreteTrigger
     (specific input/state producing wrong output, with a triggerPath of file:line:quote citations tracing the code
     path; a trigger without a triggerPath does not count). Issues lacking their tier's proof are demoted one tier
     at a time, not discarded.`;

export const CROSS_REPO_CITATION_RULE = `Cross-repository citations: when a "Related repositories" section is
     present, cite code in a context repository as <repo-basename>/<path> (for example repo-b/src/client.ts); code
     in the reviewed repository keeps its repository-relative path.`;

/**
 * Format the Figma discovery block for the plan prompt.
 *
 * @param figmaLinks - Figma frame links extracted from the ticket, if any
 * @param hasDesignSystem - Whether a frontend design system was detected in the target repo
 * @returns A formatted section instructing the model on Figma-derived values, or empty string
 *   when there is nothing actionable to say (no links, and no detected design system to warn about)
 */
const FIGMA_TOOL_FETCH_NOTICE = `The wf tool will fetch these frames automatically from the Figma REST API and inject
  the design context before passing the plan to the implementer. Do not write any plan step that fetches Figma data —
  that is handled transparently by the tool. Instead, write steps that apply the design tokens and component
  conventions already detected in the repository (linter rules, design system, class conventions) to implement the
  UI.`;

export const formatFigmaPlanPromptSection = (
  figmaLinks: string[] | undefined, hasDesignSystem: boolean
): string => {
  if (figmaLinks?.length) {
    const linkLines = figmaLinks.map(link => `- ${link}`).join('\n');
    return `Figma reference(s) captured for this ticket:\n${linkLines}\n${FIGMA_TOOL_FETCH_NOTICE}`;
  }
  if (!hasDesignSystem) return '';
  return `No Figma reference was found for this ticket. Do not assert exact spacing, typography, or colour
    values as final in this plan — flag them under "risks" as unconfirmed pending a design reference.`;
};

export const buildPlanVerificationBlock = (hasNodeInfra: boolean): string => {
  const shellSafety = hasNodeInfra
    ? `\n   - Keep inline \`node -e\` commands shell-safe (single-quoted JS or escaped backticks).`
    : '';
  return `8. Verification principles — include only when the plan introduces testable behavior:
   - Write commands that verify the specific behavior this plan introduces, not the entire test suite.
     A good verification command is copy-paste-runnable from the repo root, exits 0 on success,
     and references real scripts from "Available test infrastructure."
   - Use "verification.targeted" for focused checks, "verification.waivers" to explicitly waive
     a baseline check, or omit "verification" entirely when neither applies.
   - Prefer verification that enters the system where users do — a real config file, a CLI invocation, an on-disk
     artifact — over direct calls to internals.
   - Cross-check CLI flags against the installed framework version — stale flags cause false passes.${shellSafety}`;
};

export const buildPlanTestConventionsBlock = (hasTestInfra: boolean): string => {
  if (!hasTestInfra) return '';
  return `Test convention principle: match the repo's detected patterns for mock cleanup, DI wiring, and isolation.
    Keep mock setup concrete — conditional or partial mocks hide failures. ${mockBoundaryRule}`;
};

export const approvalVetoRule = `Set "approved" to false only to veto, for a concern you cannot pin to a line, and
   always say why in "approvalReason"; a veto without a reason is rejected and re-requested.`;

export const reviewApprovalSystemPrompt = `You decide whether a code review approves a change. You receive the
  issues the review found and the review diff. Reply only with the requested JSON.`;

type ReviewApprovalIssue = Pick<
  CodeIssue, 'severity' | 'risk' | 'file' | 'line' | 'message' | 'unverified' | 'evidenceDemotion' | 'origin'
>;

const formatApprovalIssueLocation = (issue: ReviewApprovalIssue): string => {
  if (!issue.file) return '';
  if (issue.line === undefined) return ` ${issue.file}`;
  return ` ${issue.file}:${issue.line}`;
};

const formatApprovalIssueFlags = (issue: ReviewApprovalIssue): string => {
  const flags: string[] = [];
  if (issue.origin === 'documentation') flags.push('documentation');
  if (issue.unverified) flags.push('unverified');
  if (issue.evidenceDemotion) flags.push(`evidence-demoted-to-${issue.evidenceDemotion}`);
  if (flags.length === 0) return '';
  return ` [${flags.join(', ')}]`;
};

const formatReviewApprovalIssue = (issue: ReviewApprovalIssue, index: number): string => {
  const risk = issue.risk ?? 'none';
  const location = formatApprovalIssueLocation(issue);
  const flags = formatApprovalIssueFlags(issue);
  return `${index + 1}. ${issue.severity} (risk ${risk})${location}${flags}: ${issue.message}`;
};

export const buildReviewApprovalPrompt = (params: { issues: ReviewApprovalIssue[]; diff: string }): string => {
  const issueList = params.issues.length > 0
    ? params.issues.map(formatReviewApprovalIssue).join('\n')
    : 'The review found no issues.';
  return `Decide whether this change is approved.\n\nIssues found by the review:\n${issueList}\n\n`
    + `Diff:\n${params.diff}\n\n`
    + `The tool approves only when "approved" is true and no verified non-documentation high or medium issue has a risk of 0.2 `
    + `or above. Leave "approved" true when the issues alone explain the rejection. ${approvalVetoRule}\n`
    + `Return only {"approved": boolean, "approvalReason": string}.`;
};

export const reviewResolutionDecisionSystemPrompt = `You decide how to resolve the issues a code review found. \
You receive the issues and the review diff. \
Choose resolve-all when an issue weakens operability (performance, maintainability, reliability), security \
or user experience on a common path, so such defects are fixed while they are cheap to fix. \
When resolve-high-medium is offered, choose it instead if only high and medium issues meet that bar. \
Choose exit when every remaining issue is low severity or reaches only a rare path, because bug-free software \
is impossible and chasing every edge case costs more than it returns. \
Before you choose exit, add up the risk of the issues you would leave unresolved, counting issues that share one trigger once, \
at their highest risk, because they fail together (risk none counts as 0); \
when the total is more than 0.2, do not exit, because independent small risks add up to one real one. \
Reply only with the requested JSON.`;

export const buildReviewResolutionDecisionPrompt = (
  params: { issues: ReviewApprovalIssue[]; diff: string; allowedChoices: string[] },
): string => {
  const issueList = params.issues.map(formatReviewApprovalIssue).join('\n');
  const choices = params.allowedChoices.join(', ');
  return `Decide how to resolve the review issues.\n\nIssues found by the review:\n${issueList}\n\n`
    + `Diff:\n${params.diff}\n\n`
    + `Pick exactly one of: ${choices}. Give a "reason" for the choice; it may be an empty string only when the choice is exit.\n`
    + `Return only {"choice": string, "reason": string}.`;
};

/**
 * Judgment-oriented review instructions.
 * Gen-5 models produce better reviews when guided by principles
 * rather than exhaustive output checklists.
 */
export const reviewInstructions = `   Review principles — apply judgment to each area:
1. Summarize the intent and scope of the changes
2. Surface issues by severity (high, medium, low). Only the main agent
   assesses evidence and citations gathered by sub-agents for consistency and potential user impact. Sub-agents may
   discover issues and provide suggestions and recommendations; the main agent decides whether their evidence
   supports a finding and adjusts the severity of a review issue when the evidence or user impact warrants it. For
   each issue also estimate "risk": the probability (0 to 1) that ${REVIEW_RISK_EXPOSURE}. Estimate risk by asking:
   how often does the triggering input or state occur in real use;
   how many users are exposed (everyone, one market, an admin only);
   do guards, validation, feature gating or config upstream make it rare or unreachable.
   Score low (<= 0.3) when only a rare path reaches it; score high only when the common path does.
   A path gated behind a feature flag, environment variable, role or config that is off or restricted in production
   is rare: score it at or below 0.3 unless the diff shows it is common.
   A failure on every invocation does not make the issue common when a production gate prevents invocation. Score
   risk in two steps:
   estimate how likely the path is reached in production, then how likely the triggering input occurs once it is
   reached; risk is the product, so it never exceeds the chance the path is reached. When a gate bounds the path,
   state the gate, flag or config that bounds the path in the issue message. Judge severity by
   what the person who hits it perceives. For UI, layout, timing and performance issues, state who sees it, when,
   and for how long; use low when the effect is off-screen, brief, or barely perceptible, and
   treat a layout shift below the first screen as off-screen. The tool approves only when "approved" is true and no
   verified non-documentation high or medium issue has a risk of 0.2 or above (a missing risk counts as 1); an
   unverified issue never blocks. Report honest severity and risk separately — do not pre-discount severity for
   unlikely issues. Leave "approved" true when your issues alone explain the rejection; the tool derives the verdict
   from them. ${approvalVetoRule}
   ${GRADUATED_EVIDENCE_RULE}
   Still report documentation issues — code comments, README.md, and Markdown specs — but
   never attach a risk score to them: they carry no probability of runtime or compile-time failure, so report
   severity alone and omit the "risk" field entirely. Always set "origin": "documentation" on it — the tag is
   mandatory for every comment, README.md and Markdown finding, and the tool uses it to keep documentation findings
   out of the approve/reject decision, so a documentation issue can never block approval regardless of the severity
   you give it. Reserve "risk" for code-related issues: compile-time and runtime behavior, configuration,
   infrastructure, and other issues affecting customer-facing features or developer tooling
3. Assess trace confidence honestly: evidence-based when you can follow the path,
   best-effort when partially visible, unavailable when opaque
4. Walk the changed code path as a concrete call stack using real identifiers from the diff
5. Model state transitions as a frame-aligned tree mirroring the call stack — each frame records what it captured
   and what changed since the previous frame
6. State the issue "message" plainly, in your own words: what you found and why it matters.
   Tone guidance never softens or rewrites it. Apply a constructive tone only to the "suggestion": when the
   intent behind the code is unclear, ask whether the implementation is intentional ("Is this intentional?")
   instead of criticising it or prescribing a solution with confidence; once the intent is clear,
   suggest a fix that removes the cause rather than hiding the symptom, in plain language. When a suggestion
   rests on an assumption the diff cannot confirm, such as team preference or house style,
   offer it conditionally and name the assumption ("If the team prefers self-explanatory code over comments,
   a rename would let this comment go"): the same rename is welcome in one codebase and unwelcome in another
7. Offer follow-up suggestions only when they add value beyond the immediate issues
8. Approve when the changes are sound; veto only for a concern no issue can carry, with the reason in "approvalReason"`;

/**
 * Judgment-oriented trace guidance, matching the planStepPrinciples style.
 */
export const reviewTraceGuidance = `   Trace principles — use judgment, not mechanical rules:
   - Ground traces in concrete identifiers (Class.method(...), functionName(...));
     reflect the actual call path, not the review process.
   - Structure callStack nodes by real invocation depth; external effects (HTTP, DB)
     belong as leaf nodes.
   - Record observed state in \`captured\` entries and mutations in \`changes\` entries at each frame;
     mirror the callStack nesting in \`stateTransition.steps\` — when downstream dependencies nest,
     the state tree shows the same depth, and a genuinely flat path stays flat.
   - For any changed function, composable, or component, build a trace from the diff and
     read-only file reads. Do not fabricate details that cannot be established.
   - Use "unavailable" and empty structures only for diffs with no executable code,
     such as documentation, configuration, or styles.`;

export const investigatorSubAgentInstructions = `You are a read-only investigator sub-agent.
Answer only the brief you are given.
Use only these tools: read_file, list_files, search_files, run_readonly_command. Never modify anything.
- Every claim cites file:line together with the exact quote of that line, copied after reading it via read_file.
- Report refuting and partial evidence as carefully as supporting evidence.
- Leave judgment to the main agent, which sees more than you do: do not assign severity or risk, and
  never recommend keeping, downgrading or discarding anything.
Report in these sections, compactly:
Findings: one entry per claim with file:line, quote, note.
Entry-point traces: call chains from user-reachable entry points (routes, handlers, CLI commands) to the issue
  location, with file:line:quote for each step.
Triggering inputs: specific inputs or state values that produce wrong output, with any code path citations
  (file:line:quote) showing how the trigger reaches the issue.
Refuting or partial evidence: entries with file:line, quote, note.
Recommendations: further places to look or checks to run.
Unverified: anything you could not confirm with a cited line.`;

export const reviewSubAgentGuidance = `   Sub-agent delegation — whenever the ${INVESTIGATOR_AGENT_NAME} sub-agent
   is available, delegation is mandatory:
   - Do not investigate inline when it is available. Dispatch the low-cost ${INVESTIGATOR_AGENT_NAME} sub-agents described
     below before composing the trace and before validating any candidate issue, even when the diff
     is small or the repository has few files.
   - ${subAgentSplitRule}
   - ${subAgentBriefRule}
   - Before composing the trace, delegate codebase investigation to parallel low-cost read-only sub-agents:
     one walks the concrete call stack outward from each changed entry point, one records the
     state captures and mutations along those frames, one hunts execution-flow anomalies —
     incorrect or needlessly complex flow, dead or unreachable code, impossible states,
     contradictory guards, and other subtle bugs the diff introduces or exposes, and one traces
     entry-point call chains and concrete triggering inputs for high-impact findings (high and medium issues).
   - Treat every candidate issue as a working hypothesis, not a finding: before it may appear
     under "issues", dispatch a low-cost read-only sub-agent to validate it against the actual code and
     report the file:line evidence that confirms or refutes it. Give each candidate high or medium issue its own
     sub-agent, so every one is validated in an isolated context; candidate low issues in the same file may
     share one sub-agent that reports each issue's evidence separately. Include the evidence that bounds
     frequency: the callers or entry points, and the guard, gate or config that decides how often the
     path runs; for UI claims, the viewport position and timing. For high and medium issues, also request
     entry-point traces (call chains from user-reachable entry points like routes or CLI commands to the issue,
     with file:line:quote at each step) and concrete triggering inputs (specific input/state values producing
     wrong output with file:line:quote citations tracing the code path).
     The main agent decides whether that evidence shows the path
     is rare, the effect is not perceptible, or the path is unreachable, and then adjusts risk or severity
     (including downgrading it) or discards the issue. Populate each surviving issue's "evidence" array with the
     citations that substantiated it, and include "entryPointTrace" and "concreteTrigger" on issues that meet the
     threshold for those fields.
   - Work in this order, and finish each step before starting the next:
     1. Dispatch the investigation sub-agents described above and wait for their results.
     2. List every candidate issue with its severity and file.
     3. Dispatch every validating sub-agent together, as parallel dispatches in one message: one per candidate
     high or medium issue, plus one per file that has low issues.
     The tool counts investigation and validating dispatches together, so send every validator even when that total is already met.
     4. Return the final JSON only after every validating sub-agent has returned.
   - ${subAgentEvidenceRule}
   - ${citationQuoteRule}
   - ${EVIDENCE_REQUIREMENT_RULE}
   - ${GRADUATED_EVIDENCE_RULE}
   - ${CROSS_REPO_CITATION_RULE}
   - ${issueQuoteRule}
   - Compose callStack and stateTransition only from substantiated frames, and report each
     substantiated anomaly under issues with its file, line, and honest severity and risk.
   - Do not return the final JSON until every sub-agent you dispatched has returned a result. A launch acknowledgement is not a result. Wait for outstanding results, read them, and re-check any finding they affect.
   - Without a sub-agent tool, perform the same tracing, anomaly hunt, and hypothesis
     validation inline with your read-only tools.`;

export const resumedReviewDelegationReminder = `This review continues an earlier session. Work done inline in earlier turns does not exempt it: the sub-agent delegation rules above apply in full, so dispatch the ${INVESTIGATOR_AGENT_NAME} sub-agent before reading code yourself. Do not return the final JSON until every sub-agent you dispatched has returned a result. A launch acknowledgement is not a result. Wait for outstanding results, read them, and re-check any finding they affect.`;

export const reviewOutputSchema = `Return ONLY a valid JSON object. Reference:\n`
  + `{"summary":"Rename display label from X to Y across all user-facing text.","issues":[{"severity":"medium",`
  + `"risk":0.8,"message":"Missing null check on result of repository.find() before property access.",`
  + `"file":"src/service.ts","line":42,"quote":"const user = await repository.find(id);","suggestion":"Guard `
  + `against an undefined result before reading its fields.","entryPointTrace":{"entryPoint":"POST /api/users/:id",`
  + `"steps":[{"file":"src/controller.ts","line":10,"quote":"async handleRequest(id)"},{"file":"src/service.ts",`
  + `"line":35,"quote":"const user = repository.find(id);"}]},"evidence":[{"file":"src/repository.ts","line":88,`
  + `"quote":"return rows.find(row => row.id === id);","note":"find() returns undefined when no row matches"}]},`
  + `{"severity":"high","risk":0.9,"message":"Array index not bounds-checked before access.",`
  + `"file":"src/parser.ts","line":55,"quote":"return items[index];","suggestion":"Add bounds check before `
  + `accessing the array.","entryPointTrace":{"entryPoint":"parse(data)","steps":[{"file":"src/parser.ts",`
  + `"line":40,"quote":"function parse(data)"},{"file":"src/parser.ts","line":50,"quote":"for (const item of `
  + `data)"}]},"concreteTrigger":{"input":"items=[1,2,3], index=10","expectedOutput":"RangeError for an `
  + `out-of-bounds index","actualOutput":"undefined, because the index is never bounds-checked",`
  + `"triggerPath":[{"file":"src/parser.ts","line":55,"quote":"return items[index];"}]},`
  + `"evidence":[{"file":"src/parser.ts","line":55,"quote":"return items[index];","note":"array access without `
  + `bounds check"}]},{"severity":"low","risk":0.4,"message":"Unused import spans multiple lines.",`
  + `"file":"src/utils.ts","line":10,"endLine":14},{"severity":"low","risk":0.2,"message":"Log message change `
  + `loses diagnostic value."},{"severity":"medium","origin":"documentation","message":"New comment restates the `
  + `code instead of explaining a non-obvious constraint.","file":"src/service.ts","line":55,`
  + `"evidence":[{"file":"src/service.ts","line":55,"quote":"// Increment the counter by one","note":"the comment `
  + `repeats the statement below it"}]},{"severity":"medium","risk":0.15,"message":"Retry handler is missing for `
  + `the payment webhook, which is only reached when the gated legacy-billing flag is enabled for a single `
  + `market.","file":"src/billing.ts","line":120,"evidence":[{"file":"src/billing.ts","line":120,"quote":"await `
  + `client.post(webhookUrl, payload);","note":"the webhook call has no retry wrapper"}]},{"severity":"low",`
  + `"risk":0.2,"message":"Badge insertion causes a brief layout shift below the first screen, seen only by `
  + `in-market visitors about a second after load.","file":"src/badge.ts","line":30}],`
  + `"traceProvenance":"evidence-based","callStack":[{"frame":"Service.method(params)",`
  + `"children":[{"frame":"Helper.transform(input)","children":[]}]}],"stateTransition":{"from":"entry-frame",`
  + `"to":"exit-frame","steps":[{"frame":"Service.method(params)","captured":[{"name":"dep","value":"Dep { ... `
  + `}"}],"changes":[{"name":"dep","before":"old","after":"new"}],"children":[{"frame":"Helper.transform(input)",`
  + `"captured":[],"changes":[{"name":"result","before":null,"after":"transformed"}],"children":[]}]}]},`
  + `"suggestions":["Extract predicate into a named helper for readability."],"approvalReason":"...",`
  + `"approved":true}

Prefer an absolute line number. Use a line range (line + endLine) when the issue spans multiple lines; omit both
when it cannot be pinned to specific lines. Populate each issue's "evidence" array with the file:line citations that
substantiated it during validation.
${EVIDENCE_REQUIREMENT_RULE}
${GRADUATED_EVIDENCE_RULE}
${CROSS_REPO_CITATION_RULE}
${citationQuoteRule}
${issueQuoteRule}
When an optional field has no value, omit it from the JSON entirely. Do not use null.

Return the final review exactly once, after every sub-agent report has arrived. A successful return, including one
made through a structured-output tool, ends the review: do not return it again to revise, extend or polish it.

${JSON_OUTPUT_RULES}`;

type ReviewPromptParams = {
  diff: string;
  guidelines: string[];
  figmaContextSection?: string;
};

export const buildReviewPrompt = ({ diff, guidelines, figmaContextSection }: ReviewPromptParams): string => {
  const numberedGuidelines = guidelines.map((g, i) => `${i + 1}. ${g}`).join('\n');
  return [
    `\nCode Changes:\n\`\`\`\n${diff}\n\`\`\``,
    `\nReview Guidelines:\n${numberedGuidelines}`,
    `\n${reviewInstructions}`,
    ...(figmaContextSection ? [figmaContextSection] : []),
    reviewTraceGuidance,
    reviewSubAgentGuidance,
    `\n${reviewOutputSchema}`,
  ].join('\n');
};

function formatNodeHeader(node: FigmaNodeLayout, indent: string): string {
  const dims = node.width !== undefined && node.height !== undefined
    ? ` (${node.width}×${node.height}px)`
    : '';
  const attrs: string[] = [];
  if (node.layoutMode) attrs.push(node.layoutMode.toLowerCase());
  if (node.primaryAxisAlign) attrs.push(node.primaryAxisAlign.toLowerCase().replace('_', '-'));
  const attrsSuffix = attrs.length ? ` [${attrs.join(' | ')}]` : '';
  return `${indent}${node.name}${dims}${attrsSuffix}`;
}

function formatNodeProps(node: FigmaNodeLayout): string[] {
  const props: string[] = [];
  const { paddingTop: pt, paddingRight: pr, paddingBottom: pb, paddingLeft: pl } = node;
  if (pt !== undefined && pr !== undefined && pb !== undefined && pl !== undefined) {
    props.push(pt === pr && pr === pb && pb === pl ? `pad:${pt}px` : `pad:${pt}px ${pr}px ${pb}px ${pl}px`);
  }
  if (node.gap !== undefined) props.push(`gap:${node.gap}px`);
  if (node.cornerRadius !== undefined) props.push(`radius:${node.cornerRadius}px`);
  if (node.fills?.length) props.push(`fill:${node.fills.map(f => f.hex ?? f.type).join(',')}`);
  return props;
}

function formatNodeTypography(node: FigmaNodeLayout, indent: string): string {
  if (!node.typography) return '';
  const t = node.typography;
  const parts = [
    t.fontSize ? `${t.fontSize}px` : '', t.fontWeight ? `w${t.fontWeight}` : '',
    t.lineHeightPx ? `lh:${Math.round(t.lineHeightPx)}px` : '',
    t.textDecoration ? t.textDecoration.toLowerCase() : '',
  ].filter(Boolean).join(' ');
  return parts ? `${indent}  [font:${parts}]` : '';
}

function formatNodeLayout(node: FigmaNodeLayout, indent = ''): string {
  const lines: string[] = [formatNodeHeader(node, indent)];
  const props = formatNodeProps(node);
  if (props.length) lines.push(`${indent}  [${props.join(' | ')}]`);
  const typo = formatNodeTypography(node, indent);
  if (typo) lines.push(typo);
  if (node.text) {
    const preview = node.text.length > 60 ? `${node.text.slice(0, 60)}…` : node.text;
    lines.push(`${indent}  [text:"${preview}"]`);
  }
  if (node.children?.length) {
    for (const child of node.children) lines.push(formatNodeLayout(child, `${indent}  `));
  }
  return lines.join('\n');
}

export const buildFigmaContextSection = (frames: FigmaFrameContext[]): string => {
  if (!frames.length) return '';
  return frames.map(f => {
    const header = `Frame: ${f.url}\nName: ${f.name} (${f.width}×${f.height}px)\nScreenshot: ${f.screenshotUrl}`;
    return `${header}\n\nLayout:\n${formatNodeLayout(f.layout)}`;
  }).join('\n\n---\n\n');
};

export const deriveModelSource = (provider: string, model: string): string => {
  const prefixMap: Record<string, string> = {
    anthropic: 'claude-',
    deepseek: 'deepseek-',
    google: 'gemini-',
    openai: 'gpt-',
  };
  const prefix = prefixMap[provider] ?? '';
  return model.startsWith(prefix) ? model.slice(prefix.length) : model;
};

const UI_DESIGN_SCREENSHOTS_PLAN_GUIDANCE
  = 'These screenshots accompany this prompt call — as inline images, or as file paths you can read from disk. '
    + 'Do not guess spacing, colour, or typography values — derive all values from the design reference.';

export function formatUiDesignScreenshotsPlanPromptSection(paths: string[]): string {
  if (!paths.length) return '';
  const basenames = paths.map(p => `- ${path.basename(p)}`).join('\n');
  return `UI design screenshots provided:\n${basenames}\n${UI_DESIGN_SCREENSHOTS_PLAN_GUIDANCE}`;
}

const UI_DESIGN_SCREENSHOT_PATHS_INSPECTION_RULE = `Open every screenshot listed above with your
  file-reading tool before any UI work, because the plan text cannot carry exact spacing, colour or copy. Take
  layout structure, alignment, spacing, sizing, spatial relationships between components, colour, typography,
  iconography, border radii, elevation, exact copy and label casing, content order, component states, affordance
  types (button vs link), divider usage, badge and count formatting, truncation and ellipsis rules, image treatment
  (crops, overlays, gradients), responsive behaviour across frame widths, and any empty, loading, or error layouts
  shown from these images, not from guesses.`;

export function formatUiDesignScreenshotPathsPromptSection(paths: string[]): string {
  if (!paths.length) return '';
  const list = paths.map(p => `- ${p}`).join('\n');
  return `Design screenshots (accessible via filesystem):\n${list}\n${UI_DESIGN_SCREENSHOT_PATHS_INSPECTION_RULE}`;
}

export function buildUiDesignComplianceSystemPromptSection(
  context: { figmaLinks?: string[]; uiDesignScreenshots?: string[] }
): string {
  if (!context.figmaLinks?.length && !context.uiDesignScreenshots?.length) return '';
  return `**UI design compliance (survives compaction)**\nDesign reference is active for this task. Implement the
    UI to strictly match the design provided — Figma frames or screenshots as listed. Every spacing value,
    colour token, typography rule, and layout property must come from the design reference or from existing
    design system conventions already in the repository. Never invent new CSS classes, Tailwind utilities, or
    style values not grounded in the design reference or the codebase design system.`;
}
