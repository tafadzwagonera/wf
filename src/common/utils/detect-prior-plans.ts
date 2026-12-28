import * as fs from 'fs';
import * as path from 'path';
import { formatPlanRisks } from './plan-risk';
import type {
  PlanCorrelationMatch,
  PlanCorrelationResult,
  PriorPlanContext,
  PriorPlanSummary,
  SourceSnippet,
} from '../types/detection.schema';
import type { FileEntry, ResolutionPlan } from '../types/ai.schema';
import {
  CANONICAL_PLAN_STEM,
  parsePlanArtifact,
  readPlanArtifactManifest,
  buildPlanArtifactManifestPath,
} from './plan-artifact';
import { getWfHomeDir } from './wf-paths';
import { resolveWorktreeSourceRepoName } from './resolve-worktree-source-repo';
import { planStepDescriptions } from './plan-steps';
import { collectWfArtifactFiles } from './collect-wf-artifact-files';
import { appendToLogFile } from '../logger/log-file-writer';
import { readHeadContent } from '../../integrations/ai/adapters/bash-file-changes';

export type { PriorPlanContext, PriorPlanSummary, PlanCorrelationMatch, PlanCorrelationResult };

export const FILE_PATH_REGEX = /[\w-/]+(?:\.[\w-]+)+/g;
export const COMPONENT_NAME_REGEX = /\b[A-Z][a-zA-Z]+(?:Service|Controller|Module|Agent|Command|Guard|Interceptor)\b/g;
export const ERROR_PATTERN_REGEX = /\b(?:Error|Exception|ENOENT|ECONNREFUSED|timeout|deadlock|race condition)\b/gi;

const englishStopwords = (
  'a about above after again all also am an and any are as at be because been before being below between both but by '
  + 'can could did do does doing down during each few for from further had has have having he her here hers him his how '
  + 'i if in into is it its just me more most my no nor not now of off on once only or other our out over own same she '
  + 'should so some such than that the their them then there these they this those through to too under until up very '
  + 'was we were what when where which while who whom why will with would you your'
).split(' ');

const domainStopwords = (
  'absent adapter adapters add adding against agent agents already append array artifact assert assertion assertions '
  + 'asserts await back backend behavior block body boolean branch build call called calls cannot case cases catch '
  + 'change changes check claude cli code command commands commit config confirm console const containing contains '
  + 'content context correct create current currently default describe diff directly empty entry error errors exact '
  + 'exactly execute exist existing exists exit expect explicit explicitly export exported extend fail failing fails '
  + 'failure failures fallback false field fields file files first fix found full function git green guard helper '
  + 'immediately implement implementation implementer import imports include includes including inside instead '
  + 'integrations issue jest json keep key leave length level line lines lint list local log logic logs loop make '
  + 'manual match matches matching may message method missing mock model module must name need needed never new non '
  + 'null object old one optional options otherwise output params parse pass passes path paths pattern per plan plus '
  + 'present private process promise prompt provider rather read real remain remove replace repo repodir required '
  + 'resolve restoreallmocks result return returned returning returns review run runs schema schemas scope second '
  + 'service session set shared signature silent silently since single site sites skip smoke source spec src stage '
  + 'stages state status step steps still string summary target test tests text three throw throws ticket top true '
  + 'two type typecheck types typescript unchanged undefined unknown update updated use used user uses utils valid '
  + 'value verification verify via warning without workflows write yarn aftereach anthropic openai'
).split(' ');

const topicStopwords: ReadonlySet<string> = new Set([...englishStopwords, ...domainStopwords]);

const DEFAULT_LIMIT = 10;
const EXTRACT_MAX_CHARS = 5000;
const TOPIC_MIN_TOKEN_LENGTH = 3;
const TOPIC_MIN_SHARED_TOKENS = 3;
const DEFAULT_JACCARD_THRESHOLD = 0.2;
const DEFAULT_TOPIC_JACCARD_THRESHOLD = 0.15;
const FORMAT_MAX_SHARED_TOPICS = 10;
const FORMAT_MAX_PLANS = 5;
const FORMAT_MAX_CHARS = 3000;
const FORMAT_CORRELATION_MAX_MATCHES = 5;
const FORMAT_CORRELATION_MAX_CHARS = 5000;

const ELLIPSIS = '...';

const truncateWithEllipsis = (text: string, maxChars: number): string =>
  text.length <= maxChars ? text : `${text.slice(0, maxChars - ELLIPSIS.length)}${ELLIPSIS}`;

export interface CorrelateOptions {
  jaccardThreshold?: number;
  topicJaccardThreshold?: number;
  maxMatches?: number;
  maxFiles?: number;
  maxLinesPerFile?: number;
  maxTotalChars?: number;
}

type LoadPlanOpts = {
  maxFiles: number;
  maxLinesPerFile: number;
  maxTotalChars: number;
  currentTotalChars: number;
};

type PlanDetailsResult = {
  affectedFiles?: string[];
  affectedFilesContext?: string[];
  risks?: string[];
  verification?: PlanCorrelationMatch['verification'];
  sourceSnippets: SourceSnippet[];
  unreadablePaths?: string[];
  totalChars: number;
};

type CorrelationMatchSource = PlanCorrelationMatch['matchSource'];

type CorrelationScored = {
  plan: PriorPlanSummary;
  overlapScore: number;
  sharedKeywords: string[];
  sharedTopics: string[];
  matchSource: CorrelationMatchSource;
};

type OverlapResult = { score: number; shared: string[] };

const isFileEntry = (value: string | FileEntry): value is FileEntry =>
  typeof value === 'object' && value !== null && 'filePath' in value && typeof value.filePath === 'string';

const extractAffectedFilePaths = (affectedFiles?: (string | FileEntry)[]): string[] =>
  (affectedFiles ?? []).map(entry => (isFileEntry(entry) ? entry.filePath : entry));

/**
 * Extract keywords from arbitrary text content.
 *
 * @param text - Raw text to extract keywords from
 * @returns Deduplicated file paths, component names, and error patterns
 */
export const extractContentKeywords = (text: string): string[] => {
  const bounded = text.slice(0, EXTRACT_MAX_CHARS);
  const filePaths = bounded.match(FILE_PATH_REGEX) ?? [];
  const componentNames = bounded.match(COMPONENT_NAME_REGEX) ?? [];
  const errorPatterns = bounded.match(ERROR_PATTERN_REGEX) ?? [];
  return [...new Set([...filePaths, ...componentNames, ...errorPatterns])];
};

const buildPlanKeywordText = (plan: ResolutionPlan): string => {
  const affectedFilePaths = extractAffectedFilePaths(plan.affectedFiles);
  const riskDescriptions = (plan.risks ?? []).map(r => r.description);
  return [plan.summary, ...planStepDescriptions(plan.steps ?? []), ...affectedFilePaths, ...riskDescriptions]
    .join(' ')
    .slice(0, EXTRACT_MAX_CHARS);
};

/**
 * Extract lowercase topic words from arbitrary text, dropping stopwords and short tokens.
 *
 * @param text - Raw text to extract topic words from
 * @returns Deduplicated topic words
 */
export const extractTopicKeywords = (text: string): string[] => {
  const tokens = text
    .slice(0, EXTRACT_MAX_CHARS)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(token => token.length >= TOPIC_MIN_TOKEN_LENGTH && !topicStopwords.has(token) && !/^\d+$/.test(token));
  return [...new Set(tokens)];
};

/**
 * Extract keywords from a persisted plan artifact.
 *
 * @param plan - Parsed plan artifact
 * @returns Deduplicated file, component, and error keywords
 */
export const extractPlanKeywords = (plan: ResolutionPlan): string[] => {
  const affectedFilePaths = extractAffectedFilePaths(plan.affectedFiles);
  const combined = buildPlanKeywordText(plan);

  const filePaths = combined.match(FILE_PATH_REGEX) ?? [];
  const componentNames = combined.match(COMPONENT_NAME_REGEX) ?? [];
  const errorPatterns = combined.match(ERROR_PATTERN_REGEX) ?? [];

  return [...new Set([...affectedFilePaths, ...filePaths, ...componentNames, ...errorPatterns])];
};

const collectPlanFilesWithStats = (planPaths: string[]): Array<{ filePath: string; mtime: number }> => {
  const files: Array<{ filePath: string; mtime: number }> = [];
  for (const filePath of planPaths) {
    try {
      files.push({ filePath, mtime: fs.statSync(filePath).mtimeMs });
    } catch {
      /* empty */
    }
  }
  return files;
};

const buildPlanSummaryBase = (
  plan: ResolutionPlan, filePath: string, ticketKey: string | null
): Omit<PriorPlanSummary, 'keywords' | 'topicKeywords'> => ({
  title: plan.summary, summary: plan.summary, filename: path.basename(filePath),
  artifactPath: filePath, steps: planStepDescriptions(plan.steps),
  action: plan.action, estimatedComplexity: plan.estimatedComplexity, ticketKey,
});

const parsePlanFile = (filePath: string): PriorPlanSummary | null => {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const plan = parsePlanArtifact(raw, filePath);
    const manifest = readPlanArtifactManifest(buildPlanArtifactManifestPath(filePath));
    return {
      ...buildPlanSummaryBase(plan, filePath, manifest?.ticketKey ?? null),
      keywords: extractPlanKeywords(plan),
      topicKeywords: extractTopicKeywords(buildPlanKeywordText(plan)),
    };
  } catch {
    return null;
  }
};

const buildPlanSummaries = (
  planFiles: Array<{ filePath: string; mtime: number }>,
  limit: number
): PriorPlanSummary[] =>
  planFiles.slice(0, limit).flatMap(({ filePath }) => {
    const summary = parsePlanFile(filePath);
    return summary ? [summary] : [];
  });

const collectRepoPlanPaths = (repoName: string): string[] => {
  const repoDir = path.join(getWfHomeDir(), repoName);
  if (!fs.existsSync(repoDir)) return [];
  return collectWfArtifactFiles(repoDir, (_filePath, fileName) => {
    const stem = fileName.replace(/\.[^.]+$/, '');
    return CANONICAL_PLAN_STEM.test(stem);
  });
};

/**
 * Detect prior plan artifacts from anywhere under `~/.wf/<repoName>/` and each `~/.wf/<alsoRepoNames>/` folder.
 *
 * @param repoName - Repository name under the wf home directory
 * @param opts - Optional detection settings
 * @param opts.limit - Maximum number of plans to return
 * @param opts.alsoRepoNames - Further repository names whose plans are merged in, newest first
 * @returns Prior plan context named after repoName; never throws
 */
export const detectPriorPlans = (
  repoName: string, opts?: { limit?: number; alsoRepoNames?: string[] }
): PriorPlanContext => {
  const limit = opts?.limit ?? DEFAULT_LIMIT;
  const planPaths = [...new Set([repoName, ...(opts?.alsoRepoNames ?? [])])].flatMap(collectRepoPlanPaths);
  const planFiles = collectPlanFilesWithStats(planPaths);
  planFiles.sort((a, b) => b.mtime - a.mtime);
  return { plans: buildPlanSummaries(planFiles, limit), repoName };
};

const formatPlanEntry = (plan: PriorPlanSummary): string[] => {
  const metadata: string[] = [];
  if (plan.estimatedComplexity) metadata.push(`complexity: ${plan.estimatedComplexity}`);
  if (plan.keywords.length > 0) metadata.push(`keywords: ${plan.keywords.join(', ')}`);
  const suffix = metadata.length > 0 ? ` (${metadata.join(', ')})` : '';
  const entry = [`- [${plan.action}] ${plan.summary}${suffix}`];
  if (plan.steps?.length) entry.push(`  Steps: ${plan.steps.map((s, i) => `${i + 1}. ${s}`).join('; ')}`);
  return entry;
};

/**
 * Format prior plans into an AI prompt section.
 *
 * @param ctx - Prior plan context
 * @param heading - Section heading; defaults to the one planning prompts use
 * @returns Prompt section or an empty string when no plans were found
 */
export const formatPriorPlansPromptSection = (ctx: PriorPlanContext, heading = 'Related prior plans'): string => {
  if (ctx.plans.length === 0) return '';
  const lines: string[] = [`${heading} (${ctx.repoName}):`,
    ...ctx.plans.slice(0, FORMAT_MAX_PLANS).flatMap(formatPlanEntry)];
  return truncateWithEllipsis(lines.join('\n'), FORMAT_MAX_CHARS);
};

const MIN_SUFFIX_SEGMENTS = 2;

const pathSuffixesLongestFirst = (filePath: string): string[] => {
  const segments = filePath.split('/');
  const minSegments = Math.min(MIN_SUFFIX_SEGMENTS, Math.max(1, segments.length - 1));
  const shortestStart = segments.length - minSegments;
  return segments.slice(0, shortestStart + 1).map((_, index) => segments.slice(index).join('/'));
};

const truncateSnippet = (raw: string, opts: LoadPlanOpts): string | null => {
  if (raw.slice(0, 512).includes('\0')) return null;
  const lines = raw.split('\n').slice(0, opts.maxLinesPerFile).join('\n');
  return lines.slice(0, opts.maxTotalChars - opts.currentTotalChars);
};

const readSnippetContent = (resolved: string, opts: LoadPlanOpts): string | null =>
  truncateSnippet(fs.readFileSync(resolved, 'utf-8'), opts);

const readCommittedSnippet = (relativePath: string, repoDir: string, opts: LoadPlanOpts): SourceSnippet | null => {
  const raw = readHeadContent(repoDir, relativePath);
  if (!raw) return null;
  appendToLogFile('INFO', `prior-plans.snippet.read-from-head repoDir=${repoDir} path=${relativePath}`, 'detect-prior-plans');
  const content = truncateSnippet(raw, opts);
  return content === null ? null : { filePath: relativePath, content };
};

const findReadableCandidate = (candidates: string[], repoDir: string): string | undefined => {
  const root = path.resolve(repoDir);
  return candidates.find(candidate => {
    const resolved = path.resolve(repoDir, candidate);
    return resolved.startsWith(root) && fs.existsSync(resolved);
  });
};

const readFirstCommittedSnippet = (candidates: string[], repoDir: string, opts: LoadPlanOpts): SourceSnippet | null => {
  for (const candidate of candidates) {
    const snippet = readCommittedSnippet(candidate, repoDir, opts);
    if (snippet) return snippet;
  }
  return null;
};

const locateSourceSnippet = (filePath: string, repoDir: string, opts: LoadPlanOpts): SourceSnippet | null => {
  const candidates = pathSuffixesLongestFirst(filePath);
  const candidate = findReadableCandidate(candidates, repoDir);
  if (!candidate) return readFirstCommittedSnippet(candidates, repoDir, opts);
  try {
    const content = readSnippetContent(path.resolve(repoDir, candidate), opts);
    return content === null ? null : { filePath: candidate, content };
  } catch { return null; }
};

const isDuplicateSnippet = (snippets: SourceSnippet[], snippet: SourceSnippet): boolean =>
  snippets.some(existing => existing.filePath === snippet.filePath);

const readSourceFile = (filePath: string, repoDir: string, opts: LoadPlanOpts): SourceSnippet | null => {
  const snippet = locateSourceSnippet(filePath, repoDir, opts);
  if (snippet && snippet.filePath !== filePath) {
    appendToLogFile(
      'INFO',
      `prior-plans.snippet.resolved-shorter-path repoDir=${repoDir} original=${filePath} resolved=${snippet.filePath}`,
      'detect-prior-plans'
    );
  }
  return snippet;
};

type SourceSnippetsResult = { snippets: SourceSnippet[]; unreadablePaths: string[]; totalChars: number };

const readSourceSnippets = (affectedFiles: string[], repoDir: string, opts: LoadPlanOpts): SourceSnippetsResult => {
  const snippets: SourceSnippet[] = [];
  const unreadablePaths: string[] = [];
  let totalChars = opts.currentTotalChars;
  for (const filePath of affectedFiles.slice(0, opts.maxFiles)) {
    if (totalChars >= opts.maxTotalChars) break;
    const snippet = readSourceFile(filePath, repoDir, { ...opts, currentTotalChars: totalChars });
    if (!snippet) unreadablePaths.push(filePath);
    if (!snippet || isDuplicateSnippet(snippets, snippet)) continue;
    snippets.push(snippet);
    totalChars += snippet.content.length;
  }
  return { snippets, unreadablePaths, totalChars };
};

/**
 * Load detail from a plan artifact for a matched prior plan.
 */
const loadPlanDetails = (plan: PriorPlanSummary, repoDir: string, opts: LoadPlanOpts): PlanDetailsResult => {
  try {
    const parsed = parsePlanArtifact(fs.readFileSync(plan.artifactPath, 'utf-8'), plan.artifactPath);
    const affectedFiles = extractAffectedFilePaths(parsed.affectedFiles);
    const { snippets, unreadablePaths, totalChars } = readSourceSnippets(affectedFiles, repoDir, opts);
    return {
      affectedFiles, affectedFilesContext: parsed.affectedFilesContext as string[] | undefined,
      risks: formatPlanRisks(parsed.risks), verification: parsed.verification,
      sourceSnippets: snippets, unreadablePaths, totalChars,
    };
  } catch {
    return { sourceSnippets: [], totalChars: opts.currentTotalChars };
  }
};

const resolveCorrelateOpts = (opts?: CorrelateOptions) => ({
  jaccardThreshold: opts?.jaccardThreshold ?? DEFAULT_JACCARD_THRESHOLD,
  topicJaccardThreshold: opts?.topicJaccardThreshold ?? DEFAULT_TOPIC_JACCARD_THRESHOLD,
  maxMatches: opts?.maxMatches ?? 3,
  maxFiles: opts?.maxFiles ?? 5,
  maxLinesPerFile: opts?.maxLinesPerFile ?? 500,
  maxTotalChars: opts?.maxTotalChars ?? 8000,
});

const isPathSuffixMatch = (keyword: string, candidate: string): boolean =>
  keyword === candidate || keyword.endsWith(`/${candidate}`) || candidate.endsWith(`/${keyword}`);

const hasPathMatch = (keyword: string, prior: Set<string>): boolean =>
  prior.has(keyword) || [...prior].some(candidate => isPathSuffixMatch(keyword, candidate));

const overlapScore = (sharedCount: number, current: Set<string>, prior: Set<string>): number => {
  const smallerSize = Math.min(current.size, prior.size);
  return smallerSize === 0 ? 0 : sharedCount / smallerSize;
};

const structuralOverlap = (current: Set<string>, prior: Set<string>): OverlapResult => {
  const shared = [...current].filter(keyword => hasPathMatch(keyword, prior));
  return { score: overlapScore(shared.length, current, prior), shared };
};

const topicOverlap = (current: Set<string>, prior: Set<string>): OverlapResult => {
  const shared = [...current].filter(keyword => prior.has(keyword));
  return { score: overlapScore(shared.length, current, prior), shared };
};

const resolveMatchSource = (structuralFired: boolean, topicFired: boolean): CorrelationMatchSource => {
  if (structuralFired && topicFired) return 'both';
  return structuralFired ? 'keyword' : 'topic';
};

const compareScored = (a: CorrelationScored, b: CorrelationScored): number => {
  const topicOnlyDiff = Number(a.matchSource === 'topic') - Number(b.matchSource === 'topic');
  return topicOnlyDiff !== 0 ? topicOnlyDiff : b.overlapScore - a.overlapScore;
};

const isTopicGateFired = (topic: OverlapResult, topicJaccardThreshold: number): boolean =>
  topic.score >= topicJaccardThreshold && topic.shared.length >= TOPIC_MIN_SHARED_TOKENS;

type CorrelationThresholds = { jaccardThreshold: number; topicJaccardThreshold: number };

type CurrentKeywordSets = { structural: Set<string>; topic: Set<string> };

const scorePlan = (
  plan: PriorPlanSummary, current: CurrentKeywordSets, opts: CorrelationThresholds
): CorrelationScored | null => {
  const structural = structuralOverlap(current.structural, new Set(plan.keywords));
  const topic = topicOverlap(current.topic, new Set(plan.topicKeywords ?? []));
  const structuralFired = structural.score >= opts.jaccardThreshold;
  const topicFired = isTopicGateFired(topic, opts.topicJaccardThreshold);
  if (!structuralFired && !topicFired) return null;
  const sharedKeywords = structuralFired ? structural.shared : [];
  const sharedTopics = topicFired ? topic.shared : [];
  const matchSource = resolveMatchSource(structuralFired, topicFired);
  return { plan, overlapScore: Math.max(structural.score, topic.score), sharedKeywords, sharedTopics, matchSource };
};

const scoreCorrelations = (
  plans: PriorPlanSummary[],
  currentSet: Set<string>,
  currentTopicSet: Set<string>,
  opts: CorrelationThresholds
): CorrelationScored[] =>
  plans
    .map(plan => scorePlan(plan, { structural: currentSet, topic: currentTopicSet }, opts))
    .filter((entry): entry is CorrelationScored => entry !== null)
    .sort(compareScored);

const buildCorrelationMatch = (
  { plan, overlapScore, sharedKeywords, sharedTopics, matchSource }: CorrelationScored, details: PlanDetailsResult
): PlanCorrelationMatch => ({
  summary: plan.summary, filename: plan.filename, action: plan.action,
  estimatedComplexity: plan.estimatedComplexity, overlapScore, sharedKeywords, sharedTopics, matchSource,
  affectedFiles: details.affectedFiles, affectedFilesContext: details.affectedFilesContext,
  risks: details.risks, verification: details.verification, sourceSnippets: details.sourceSnippets,
  unreadablePaths: details.unreadablePaths,
});

const gatherCorrelationMatches = (
  scored: CorrelationScored[], repoDir: string, opts: LoadPlanOpts & { maxMatches: number }
): PlanCorrelationMatch[] => {
  const matches: PlanCorrelationMatch[] = [];
  let cumulativeChars = 0;
  for (const entry of scored.slice(0, opts.maxMatches)) {
    const details = loadPlanDetails(entry.plan, repoDir, { ...opts, currentTotalChars: cumulativeChars });
    cumulativeChars = details.totalChars;
    matches.push(buildCorrelationMatch(entry, details));
  }
  return matches;
};

/**
 * Correlate current content against prior plans by keyword overlap, scored against the smaller keyword set.
 * For matches, loads full plan details and reads source files.
 *
 * @param currentContent - The current ticket/issue content
 * @param priorPlans - Prior plan context from detectPriorPlans
 * @param repoDir - Absolute path to the repository root
 * @param opts - Optional correlation settings
 * @returns Correlation result with matches; never throws
 */
export const correlatePlans = (
  currentContent: string, priorPlans: PriorPlanContext, repoDir: string, opts?: CorrelateOptions
): PlanCorrelationResult => {
  const resolved = resolveCorrelateOpts(opts);
  const currentSet = new Set(extractContentKeywords(currentContent));
  const currentTopicSet = new Set(extractTopicKeywords(currentContent));
  const scored = scoreCorrelations(priorPlans.plans, currentSet, currentTopicSet, {
    jaccardThreshold: resolved.jaccardThreshold,
    topicJaccardThreshold: resolved.topicJaccardThreshold,
  });
  const matches = gatherCorrelationMatches(scored, repoDir, { ...resolved, currentTotalChars: 0 });
  return { matches, repoName: priorPlans.repoName };
};

const appendSnippetLines = (snippet: SourceSnippet, lines: string[]): void => {
  const ext = path.extname(snippet.filePath).slice(1) || 'text';
  lines.push(`  Source (${snippet.filePath}):`, `  \`\`\`${ext}`, `  ${snippet.content}`, '  ```');
};

const appendMatchLines = (match: PlanCorrelationMatch, lines: string[]): void => {
  const sharedPart = match.sharedKeywords.length ? `, shared: ${match.sharedKeywords.join(', ')}` : '';
  lines.push(`- [${match.action}] ${match.summary} (overlap: ${match.overlapScore.toFixed(2)}${sharedPart})`);
  if (match.sharedTopics?.length) {
    lines.push(`  Similar problem: ${match.sharedTopics.slice(0, FORMAT_MAX_SHARED_TOPICS).join(', ')}`);
  }
  if (match.affectedFiles?.length) lines.push(`  Affected: ${match.affectedFiles.join(', ')}`);
  if (match.risks?.length) lines.push(`  Risks: ${match.risks.join('; ')}`);
  for (const snippet of match.sourceSnippets) appendSnippetLines(snippet, lines);
};

/**
 * Format plan correlation matches for AI prompt injection.
 *
 * @param result - Plan correlation result
 * @returns Formatted prompt section, or empty string when no matches
 */
export const formatPlanCorrelationPromptSection = (result: PlanCorrelationResult): string => {
  if (result.matches.length === 0) return '';
  const header = `Prior plan correlation (${result.repoName}):`;
  const lines: string[] = [header];
  let totalChars = header.length;
  for (const match of result.matches.slice(0, FORMAT_CORRELATION_MAX_MATCHES)) {
    if (totalChars >= FORMAT_CORRELATION_MAX_CHARS) break;
    const before = lines.length;
    appendMatchLines(match, lines);
    totalChars += lines.slice(before).reduce((sum, line) => sum + line.length + 1, 0);
  }
  return truncateWithEllipsis(lines.join('\n'), FORMAT_CORRELATION_MAX_CHARS);
};

export interface PlanCorrelationDiscovery {
  priorPlans: PriorPlanContext;
  planCorrelation: PlanCorrelationResult;
}

export const gatherPlanCorrelation = (content: string, repoDir: string): PlanCorrelationDiscovery => {
  const sourceRepoName = resolveWorktreeSourceRepoName(repoDir);
  const alsoRepoNames = sourceRepoName ? [sourceRepoName] : [];
  const priorPlans = detectPriorPlans(path.basename(repoDir), { alsoRepoNames });
  return { priorPlans, planCorrelation: correlatePlans(content, priorPlans, repoDir) };
};

const matchedOnWording: Record<PlanCorrelationMatch['matchSource'], string> = {
  keyword: 'file paths and symbols',
  topic: 'problem wording',
  both: 'file paths, symbols and problem wording',
};

export const formatPlanCorrelationReport = (result: PlanCorrelationResult): string[] => {
  if (result.matches.length === 0) return [`No prior plans correlated (${result.repoName})`];
  const matchLines = result.matches.flatMap(match => {
    const line = `  - ${match.filename} [${match.action}] overlap ${match.overlapScore.toFixed(2)} / 1 (${matchedOnWording[match.matchSource]})`;
    if (!match.unreadablePaths?.length) return [line];
    return [line, `    unreadable source paths: ${match.unreadablePaths.join(', ')}`];
  });
  return [`Correlated prior plans (${result.repoName}):`, ...matchLines];
};
