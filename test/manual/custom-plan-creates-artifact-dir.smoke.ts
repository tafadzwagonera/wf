/**
 * Manual smoke test: `wf issue -c <absolute plan>` creates a never-used ~/.wf/<folder>/ before writing the plan
 *
 * Run (after `yarn build`): nr test:manual custom-plan-creates-artifact-dir.smoke
 *
 * Scenario: `node dist/main.js issue -c <abs>/plan.md -a fix --no-branch --to plan` from a repo folder whose
 * `~/.wf/repo/` does not exist yet, with a fake `claude` on PATH and an isolated HOME. The plan source lives
 * outside the artifact folder, so no earlier stage creates it.
 *
 * Verify:
 *   1. `~/.wf/repo/` does not exist before the run.
 *   2. The run exits 0 and its output has no ENOENT.
 *   3. `~/.wf/repo/` holds exactly one `*-fix-plan.json` that parses and carries the canned summary.
 *   4. `~/.wf/repo/` holds one `*.sources.json` manifest with sourceKind "custom".
 *   5. The fake claude was spawned once.
 *   6. With `~/.wf/repo/` already present, a marker file in it survives the run and the plan is still written.
 *
 * Wire up: support/plan-cli-harness.ts (temp repo, fake `claude` on PATH, isolated HOME); requires `yarn build`.
 * Teardown: the temp root (repo, sources, bin, home, prompts) is removed.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  cleanupPlanHarness, countPlanSpawns, runWfCli, setupPlanHarness, type PlanHarness,
} from './support/plan-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const cannedSummary = 'Smoke plan for missing artifact directory';

const plan = {
  action: 'fix',
  summary: cannedSummary,
  steps: ['Edit repo/src/index.ts.'],
  estimatedComplexity: 'low',
  affectedFiles: [{ filePath: 'repo/src/index.ts', status: 'found' }],
  affectedRepositories: ['repo'],
  risks: [],
};

const artifactDir = (harness: PlanHarness): string => path.join(harness.homeDir, '.wf', 'repo');

const listArtifacts = (harness: PlanHarness, suffix: string): string[] =>
  fs.existsSync(artifactDir(harness)) ? fs.readdirSync(artifactDir(harness)).filter(name => name.endsWith(suffix)) : [];

const runIssueWithAbsolutePlan = (harness: PlanHarness): { exitCode: number | null; output: string } => {
  const sourceDir = path.join(harness.tempRoot, 'sources');
  fs.mkdirSync(sourceDir, { recursive: true });
  const sourcePath = path.join(sourceDir, 'plan.md');
  fs.writeFileSync(sourcePath, '# Smoke plan\n\nSource outside the artifact folder.\n');
  return runWfCli(harness, ['issue', '-c', sourcePath, '-a', 'fix', '--no-branch', '--to', 'plan', '--silent']);
};

const withHarness = (fn: (harness: PlanHarness) => void): void => {
  const harness = setupPlanHarness('wf-artifact-dir-', plan, { 'src/index.ts': 'export const x = 1;\n' });
  try {
    fn(harness);
  } finally {
    cleanupPlanHarness(harness);
  }
};

const readSingleArtifactField = (harness: PlanHarness, suffix: string, field: string): unknown => {
  const files = listArtifacts(harness, suffix);
  return files.length === 1
    ? JSON.parse(fs.readFileSync(path.join(artifactDir(harness), files[0]), 'utf-8'))[field]
    : undefined;
};

function verifyPlanJsonInNewFolder(harness: PlanHarness): void {
  const planFiles = listArtifacts(harness, '-fix-plan.json');
  assert('exactly one plan JSON is written in the new folder', planFiles.length === 1, planFiles.join(', '));
  const savedSummary = readSingleArtifactField(harness, '-fix-plan.json', 'summary');
  assert('plan JSON carries the canned summary', savedSummary === cannedSummary, String(savedSummary));
}

function verifyManifestInNewFolder(harness: PlanHarness): void {
  const manifests = listArtifacts(harness, '.sources.json');
  assert('exactly one manifest is written in the new folder', manifests.length === 1, manifests.join(', '));
  const sourceKind = readSingleArtifactField(harness, '.sources.json', 'sourceKind');
  assert('manifest sourceKind is "custom"', sourceKind === 'custom', String(sourceKind));
}

function verifyMissingFolderIsCreated(): void {
  withHarness(harness => {
    assert('artifact folder does not exist before the run', !fs.existsSync(artifactDir(harness)));
    const { exitCode, output } = runIssueWithAbsolutePlan(harness);
    assert('run exits 0', exitCode === 0, output.slice(-800));
    assert('output has no ENOENT', !output.includes('ENOENT'), output.slice(-800));
    verifyPlanJsonInNewFolder(harness);
    verifyManifestInNewFolder(harness);
    assert('fake claude was spawned once', countPlanSpawns(harness) === 1, String(countPlanSpawns(harness)));
  });
}

function verifyExistingFolderIsLeftAlone(): void {
  withHarness(harness => {
    const markerPath = path.join(artifactDir(harness), 'keep.txt');
    fs.mkdirSync(artifactDir(harness), { recursive: true });
    fs.writeFileSync(markerPath, 'original');
    const { exitCode, output } = runIssueWithAbsolutePlan(harness);
    assert('run exits 0 with an existing folder', exitCode === 0, output.slice(-800));
    assert('marker file keeps its content', fs.readFileSync(markerPath, 'utf-8') === 'original');
    assert('plan JSON is written beside the marker', listArtifacts(harness, '-fix-plan.json').length === 1);
  });
}

console.log('\n custom plan creates a missing artifact folder\n');
verifyMissingFolderIsCreated();
verifyExistingFolderIsLeftAlone();
summarise(counts);
