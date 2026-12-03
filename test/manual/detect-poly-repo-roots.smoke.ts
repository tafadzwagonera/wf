/**
 * Manual Test: issue:plan --detect resolves the right project in a poly repo and in a workspace package
 *
 * Run: nr test:manual detect-poly-repo-roots.smoke
 *
 * Verifies:
 *   1. both runs exit 0 and write their -o json file
 *   2. poly repo: pm.projectRoot ends with /frontend, packageManager npm, source child-dir
 *   3. poly repo: repoConventions.siblingProjects lists /api as python
 *   4. poly repo: testInfra lists node at dir "frontend" and python at dir "api"
 *   5. workspace package: yarn from the workspace root (workspaceKind yarn, source workspace-root)
 *   6. workspace package: toolchainWarnings mention the impossible .nvmrc version
 *   7. neither run changes the fixture repos
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createAnchoredReposDir, createChecker, gitInit, runAnchoredCli, runMain, snapshotTree, writeFile, writeProviderConfig,
  type AnchoredReposDir,
} from './support/detect-cli-harness';
import { summarise } from './support/reporter';

const { counts, check } = createChecker();

type Json = Record<string, any>;

interface DetectRun {
  status: number | null;
  output: string;
  report: Json;
  unchanged: boolean;
}

const runDetect = (cwd: string, out: string, dirs: AnchoredReposDir): DetectRun => {
  const before = snapshotTree(cwd);
  const args = ['issue:plan', '--detect', 'pm', 'repo-conventions', 'test-infra', '-f', 'json', '-s', '-o', out];
  const run = runAnchoredCli(args, cwd, dirs);
  const report = fs.existsSync(out) ? (JSON.parse(fs.readFileSync(out, 'utf-8')) as Json) : {};
  return { status: run.status, output: run.output, report, unchanged: snapshotTree(cwd) === before };
};

const seedPolyRepo = (root: string): void => {
  writeFile(path.join(root, 'frontend', 'package.json'), JSON.stringify({ name: 'frontend', scripts: { test: 'jest' } }));
  writeFile(path.join(root, 'frontend', 'package-lock.json'));
  writeFile(path.join(root, 'api', 'pyproject.toml'), '[tool.ruff]\n');
  gitInit(root);
  writeProviderConfig(root, 'openai');
};

const seedWorkspace = (root: string, member: string): void => {
  const manifest = { name: 'root', workspaces: ['packages/*'], packageManager: 'yarn@1.22.22' };
  writeFile(path.join(root, 'package.json'), JSON.stringify(manifest));
  writeFile(path.join(root, 'yarn.lock'));
  writeFile(path.join(root, '.nvmrc'), '999.0.0');
  writeFile(path.join(member, 'package.json'), JSON.stringify({ name: '@app/fe' }));
  gitInit(root);
  writeProviderConfig(member, 'openai');
};

const checkPoly = (result: DetectRun): void => {
  const pm: Json = result.report.pm ?? {};
  const siblings: Json[] = result.report.repoConventions?.siblingProjects ?? [];
  const ecosystems: Json[] = result.report.testInfra?.ecosystems ?? [];
  check(result.status === 0 && Object.keys(result.report).length > 0, 'poly repo run exits 0 and writes json', result.output);
  check(String(pm.projectRoot).endsWith('/frontend') && pm.packageManager === 'npm' && pm.packageManagerSource === 'child-dir', 'poly repo resolves frontend with npm (child-dir)', JSON.stringify(pm));
  check(siblings.some(s => String(s.dir).endsWith('/api') && s.ecosystem === 'python'), 'api is listed as a python sibling', JSON.stringify(siblings));
  check(
    ecosystems.some(e => e.ecosystem === 'node' && e.dir === 'frontend') && ecosystems.some(e => e.ecosystem === 'python' && e.dir === 'api'),
    'test infra lists node at frontend and python at api', JSON.stringify(ecosystems.map(e => [e.ecosystem, e.dir])),
  );
};

const checkWorkspace = (result: DetectRun): void => {
  const pm: Json = result.report.pm ?? {};
  const warnings: string[] = pm.toolchainWarnings ?? [];
  check(result.status === 0 && Object.keys(result.report).length > 0, 'workspace run exits 0 and writes json', result.output);
  check(
    pm.packageManager === 'yarn' && pm.workspaceKind === 'yarn' && String(pm.workspaceRoot).endsWith('/ws') && pm.packageManagerSource === 'workspace-root',
    'workspace package resolves yarn from the workspace root', JSON.stringify(pm),
  );
  check(warnings.some(w => w.includes('999.0.0')), 'toolchain warnings mention the impossible .nvmrc version', JSON.stringify(warnings));
};

const runScenarios = (dirs: AnchoredReposDir, outDir: string): void => {
  const poly = path.join(dirs.outsideDir, 'flagsmith');
  const workspace = path.join(dirs.outsideDir, 'ws');
  const member = path.join(workspace, 'packages', 'fe');
  seedPolyRepo(poly);
  seedWorkspace(workspace, member);
  const polyResult = runDetect(poly, path.join(outDir, 'poly.json'), dirs);
  const wsResult = runDetect(member, path.join(outDir, 'ws.json'), dirs);
  checkPoly(polyResult);
  checkWorkspace(wsResult);
  check(polyResult.unchanged && wsResult.unchanged, 'neither run changed the fixture repos');
};

const main = (): void => {
  console.log('\n issue:plan --detect in poly repos and workspaces\n');
  const dirs = createAnchoredReposDir([]);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-detect-out-'));
  try {
    runScenarios(dirs, outDir);
  } finally {
    dirs.cleanup();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  summarise(counts);
};

runMain(main);
