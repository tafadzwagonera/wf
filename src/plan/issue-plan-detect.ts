import * as fs from 'node:fs';
import * as YAML from 'yaml';
import { resolveCustomArtifactDir } from '../common/utils/wf-paths';
import type { PlanArtifactFormat } from '../common/types/plan-artifact.schema';
import { ValidationError } from '../common/utils/errors';
import { formatPlanCorrelationReport, formatPriorPlansPromptSection, gatherPlanCorrelation } from '../common/utils/detect-prior-plans';
import * as path from 'node:path';
import {
  formatRepoConventionsPromptSection, detectRepoConventions, resolvePackageManager, type PackageManagerResolution,
} from '../common/utils/detect-repo-conventions';
import { detectTestInfra, formatTestInfraPromptSection } from '../common/utils/detect-test-infra';
import { matchUiRelevantTerms } from '../common/utils/detect-ui-relevance';
import type { ProjectRoot, ProjectRoots, WorkspaceMember } from '../common/utils/resolve-project-roots';
import { verifyPackageManager, type PackageManagerVerification } from '../common/utils/verify-package-manager';

export const planDetectKinds = ['prior-plans', 'repo-conventions', 'pm', 'test-infra', 'ui'] as const;

export type PlanDetectKind = (typeof planDetectKinds)[number];

const jsonKeyByKind: Record<PlanDetectKind, string> = {
  'prior-plans': 'priorPlans',
  'repo-conventions': 'repoConventions',
  pm: 'pm',
  'test-infra': 'testInfra',
  ui: 'ui',
};

const TICKET_TEXT_NEEDED = 'ticket text is needed for ui detection; pass -k <key> or -c <plan.md>';
const INSTALL_HINT = 'run wf issue:implement or issue:review to be offered an install';

export interface PlanDetectParams {
  kinds: PlanDetectKind[];
  repoDir: string;
  format: PlanArtifactFormat;
  ticketText?: string;
  onProgress?: (line: string) => void;
}

export interface PlanDetectResult {
  rendered: string;
  succeeded: number;
  failed: number;
}

interface PmValue {
  projectRoot: string;
  workspaceRoot?: string;
  workspaceKind?: string;
  workspaceMembers?: WorkspaceMember[];
  packageManager: string;
  packageManagerSource: string;
  installedVersion?: string;
  verification?: { reason: string; detail: string };
  hint?: string;
  toolchainWarnings: string[];
}

interface KindOutput {
  value: unknown;
  markdown: string;
}

export const parsePlanDetectKinds = (raw: string[]): PlanDetectKind[] => {
  const unknownKinds = raw.filter(kind => !(planDetectKinds as readonly string[]).includes(kind));
  if (unknownKinds.length > 0) {
    throw new ValidationError(`Unknown detect kind: ${unknownKinds.join(', ')}. Valid kinds: ${planDetectKinds.join(', ')}`);
  }
  return raw.length === 0 ? [...planDetectKinds] : (raw as PlanDetectKind[]);
};

export const isStructuredFormat = (format: PlanArtifactFormat | undefined): boolean =>
  format === 'json' || format === 'yaml' || format === 'yml';

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const detectPmWithoutProject = (roots: ProjectRoots): KindOutput => {
  const candidates = roots.projects.map(({ dir, ecosystem }) => ({ dir, ecosystem }));
  const reason = candidates.length > 0
    ? 'several projects sit under this directory, so no package manager was chosen'
    : 'no Node project was found';
  const lines = [`- ${reason}`, ...candidates.map(c => `- Candidate: ${c.dir} (${c.ecosystem})`)];
  return { value: { candidates, reason }, markdown: lines.join('\n') };
};

const describeVerification = (verification: PackageManagerVerification): string =>
  verification.ok ? verification.version : `unavailable (${verification.detail})`;

const formatPmMarkdown = (value: PmValue, verification: PackageManagerVerification): string => [
  `- Project root: ${value.projectRoot}`,
  ...(value.workspaceRoot ? [`- Workspace root: ${value.workspaceRoot} (${value.workspaceKind})`] : []),
  ...(value.workspaceMembers?.length ? [`- Members: ${value.workspaceMembers.map(m => m.name).join(', ')}`] : []),
  `- Package manager: ${value.packageManager} (source: ${value.packageManagerSource})`,
  `- Installed version: ${describeVerification(verification)}`,
  ...(value.hint ? [`- Hint: ${value.hint}`] : []),
  ...value.toolchainWarnings.map(warning => `- Toolchain warning: ${warning}`),
].join('\n');

const buildPmValue = (
  resolution: PackageManagerResolution, project: ProjectRoot, verification: PackageManagerVerification, repoDir: string,
): PmValue => ({
  projectRoot: project.dir,
  workspaceRoot: project.workspaceRoot,
  workspaceKind: project.workspaceKind,
  workspaceMembers: project.workspaceMembers,
  packageManager: resolution.packageManager,
  packageManagerSource: resolution.source,
  installedVersion: verification.ok ? verification.version : undefined,
  verification: verification.ok ? undefined : { reason: verification.reason, detail: verification.detail },
  hint: !verification.ok && verification.reason === 'missing' ? INSTALL_HINT : undefined,
  toolchainWarnings: detectRepoConventions(repoDir).toolchainWarnings ?? [],
});

const detectPm = (repoDir: string): KindOutput => {
  const resolution = resolvePackageManager(repoDir);
  const { project } = resolution;
  if (!project) return detectPmWithoutProject(resolution.roots);
  const verification = verifyPackageManager({
    packageManager: resolution.packageManager, projectRoot: project.dir, workspaceRoot: project.workspaceRoot,
  });
  const value = buildPmValue(resolution, project, verification, repoDir);
  return { value, markdown: formatPmMarkdown(value, verification) };
};

const detectConventions = (repoDir: string): KindOutput => {
  const conventions = detectRepoConventions(repoDir);
  const markdown = formatRepoConventionsPromptSection(conventions, path.basename(repoDir));
  return { value: conventions, markdown: markdown || 'No meaningful repository conventions detected.' };
};

const detectInfra = (repoDir: string): KindOutput => {
  const testInfra = detectTestInfra(repoDir);
  const { packageManager } = resolvePackageManager(repoDir);
  return { value: testInfra, markdown: formatTestInfraPromptSection(testInfra, packageManager) };
};

const detectPrior = (repoDir: string, ticketText: string | undefined): KindOutput => {
  const repoName = path.basename(repoDir);
  if (!ticketText) {
    const { priorPlans } = gatherPlanCorrelation('', repoDir);
    const markdown = formatPriorPlansPromptSection(priorPlans, 'Recent prior plans') || `No prior plans found for ${repoName}.`;
    return { value: { priorPlans }, markdown };
  }
  const { priorPlans, planCorrelation } = gatherPlanCorrelation(ticketText, repoDir);
  return {
    value: { priorPlans, planCorrelation },
    markdown: [formatPriorPlansPromptSection(priorPlans), ...formatPlanCorrelationReport(planCorrelation)].filter(Boolean).join('\n'),
  };
};

const detectUi = (ticketText: string | undefined): KindOutput => {
  if (!ticketText) return { value: { message: TICKET_TEXT_NEEDED }, markdown: TICKET_TEXT_NEEDED };
  const matchedTerms = matchUiRelevantTerms(ticketText);
  const relevant = matchedTerms.length > 0;
  return {
    value: { relevant, matchedTerms },
    markdown: relevant ? `UI-relevant. Matched terms: ${matchedTerms.join(', ')}` : 'Not UI-relevant. No UI terms matched.',
  };
};

const runKind = (kind: PlanDetectKind, params: PlanDetectParams): KindOutput => {
  switch (kind) {
    case 'pm': return detectPm(params.repoDir);
    case 'repo-conventions': return detectConventions(params.repoDir);
    case 'test-infra': return detectInfra(params.repoDir);
    case 'prior-plans': return detectPrior(params.repoDir, params.ticketText);
    case 'ui': return detectUi(params.ticketText);
  }
};

const settleKind = (kind: PlanDetectKind, params: PlanDetectParams): KindOutput & { failed: boolean } => {
  params.onProgress?.(`[detect] ${kind}`);
  try {
    return { ...runKind(kind, params), failed: false };
  } catch (error) {
    const message = describeError(error);
    return { value: { error: message }, markdown: `Error: ${message}`, failed: true };
  }
};

/**
 * Run the read-only detectors and render their results.
 *
 * @param params - Kinds to run, the anchor repository directory, output format and optional ticket text
 * @returns The rendered text and how many kinds succeeded or failed; a throwing detector is reported under its kind
 */
export const runPlanDetection = (params: PlanDetectParams): PlanDetectResult => {
  const settled = params.kinds.map(kind => ({ kind, ...settleKind(kind, params) }));
  const failed = settled.filter(s => s.failed).length;
  const byKey = Object.fromEntries(settled.map(s => [jsonKeyByKind[s.kind], s.value]));
  const rendered = renderDetection(settled, byKey, params.format);
  return { rendered, succeeded: settled.length - failed, failed };
};

interface SettledKind {
  kind: PlanDetectKind;
  markdown: string;
}

const renderDetection = (
  settled: SettledKind[], byKey: Record<string, unknown>, format: PlanArtifactFormat,
): string => {
  if (format === 'json') return JSON.stringify(byKey, null, 2);
  if (format === 'yaml' || format === 'yml') return YAML.stringify(byKey);
  return settled.map(s => `## ${s.kind}\n${s.markdown}`).join('\n\n');
};

export interface DetectOutputOptions {
  save?: boolean;
  output?: string;
}

const detectFileExtensions: Record<PlanArtifactFormat, string> = { json: 'json', md: 'md', yaml: 'yaml', yml: 'yml' };

const nearestExistingAncestor = (target: string): string => {
  const parent = path.dirname(target);
  return fs.existsSync(parent) || parent === target ? parent : nearestExistingAncestor(parent);
};

const assertWritableAncestor = (resolved: string): void => {
  const ancestor = nearestExistingAncestor(resolved);
  if (!fs.statSync(ancestor).isDirectory()) {
    throw new ValidationError(`--output path ${resolved} is not usable because ${ancestor} is not a directory`);
  }
  try {
    fs.accessSync(ancestor, fs.constants.W_OK);
  } catch {
    throw new ValidationError(`--output path ${resolved} is not writable: no write access to ${ancestor}`);
  }
};

const assertWritableOutputPath = (output: string): void => {
  if (output.trim() === '') throw new ValidationError('--output requires a non-empty file path');
  const resolved = path.resolve(output);
  if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    throw new ValidationError(`--output must be a file path, but ${resolved} is a directory`);
  }
  assertWritableAncestor(resolved);
};

export const validateDetectOutputOptions = ({ save, output }: DetectOutputOptions): void => {
  if (save && output !== undefined) throw new ValidationError('--save cannot be used together with --output');
  if (output !== undefined) assertWritableOutputPath(output);
};

export const resolveSavedDetectPath = (repoDir: string, format: PlanArtifactFormat, now: Date = new Date()): string =>
  path.join(resolveCustomArtifactDir(repoDir), `${now.toISOString().slice(0, 10)}-detect.${detectFileExtensions[format]}`);

export const writeDetectFile = (filePath: string, rendered: string): string => {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, rendered.endsWith('\n') ? rendered : `${rendered}\n`);
  return resolved;
};
