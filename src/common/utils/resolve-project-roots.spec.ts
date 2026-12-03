import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveProjectRoots } from './resolve-project-roots';

let root: string;

const write = (relativePath: string, content = ''): void => {
  const full = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
};

const writeJson = (relativePath: string, value: unknown): void => write(relativePath, JSON.stringify(value));

describe('resolveProjectRoots', () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-roots-'));
    fs.mkdirSync(path.join(root, '.git'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('resolves a root package.json as the start-dir project', () => {
    writeJson('package.json', { name: 'app' });
    write('package-lock.json');

    const result = resolveProjectRoots(root);

    expect(result.gitRoot).toBe(root);
    expect(result.primary).toMatchObject({ dir: root, ecosystem: 'node', source: 'start-dir' });
    expect(result.primary?.workspaceRoot).toBeUndefined();
  });

  it('resolves a Yarn 1 workspace member to the workspace root', () => {
    writeJson('package.json', { name: 'root', workspaces: ['packages/*'], packageManager: 'yarn@1.22.22' });
    write('yarn.lock');
    writeJson('packages/fe/package.json', { name: '@app/fe' });
    writeJson('packages/be/package.json', { name: '@app/be' });

    const result = resolveProjectRoots(path.join(root, 'packages/fe'));

    expect(result.primary).toMatchObject({
      dir: path.join(root, 'packages/fe'),
      workspaceRoot: root,
      workspaceKind: 'yarn',
      yarnBerry: false,
      source: 'start-dir',
    });
    expect(result.gitRoot).toBe(root);
    expect(result.primary?.workspaceMembers?.map(m => m.name)).toEqual(['@app/be', '@app/fe']);
  });

  it('lists workspace members by name from the workspace root', () => {
    writeJson('package.json', { name: 'root', workspaces: ['packages/*'] });
    write('yarn.lock');
    writeJson('packages/fe/package.json', { name: '@app/fe' });
    writeJson('packages/be/package.json', { name: '@app/be' });

    const result = resolveProjectRoots(root);

    expect(result.primary?.workspaceMembers).toEqual([
      { dir: path.join(root, 'packages/be'), name: '@app/be' },
      { dir: path.join(root, 'packages/fe'), name: '@app/fe' },
    ]);
  });

  it('marks Yarn Berry when .yarnrc.yml is present', () => {
    writeJson('package.json', { name: 'root', workspaces: ['packages/*'] });
    write('yarn.lock');
    write('.yarnrc.yml');

    expect(resolveProjectRoots(root).primary).toMatchObject({ workspaceKind: 'yarn', yarnBerry: true });
  });

  it('classifies a workspace with .yarnrc.yml and no lockfile or packageManager as Yarn Berry', () => {
    writeJson('package.json', { name: 'root', workspaces: ['packages/*'] });
    write('.yarnrc.yml');
    writeJson('packages/a/package.json', { name: 'a' });

    const result = resolveProjectRoots(root);

    expect(result.primary).toMatchObject({ dir: root, workspaceRoot: root, workspaceKind: 'yarn', yarnBerry: true });
    expect(result.primary?.workspaceMembers).toEqual([{ dir: path.join(root, 'packages/a'), name: 'a' }]);
  });

  it('does not attach a descendant project that no workspace glob matches', () => {
    writeJson('package.json', { name: 'root', workspaces: ['packages/*'], packageManager: 'yarn@1.22.22' });
    writeJson('examples/demo/package.json', { name: 'demo' });

    const result = resolveProjectRoots(path.join(root, 'examples/demo'));

    expect(result.primary).toMatchObject({ dir: path.join(root, 'examples/demo'), source: 'start-dir' });
    expect(result.primary?.workspaceRoot).toBeUndefined();
  });

  it('detects npm workspaces from package-lock.json', () => {
    writeJson('package.json', { name: 'root', workspaces: { packages: ['apps/*'] } });
    write('package-lock.json');
    writeJson('apps/web/package.json', { name: 'web' });

    const result = resolveProjectRoots(path.join(root, 'apps/web'));

    expect(result.primary).toMatchObject({
      dir: path.join(root, 'apps/web'), workspaceRoot: root, workspaceKind: 'npm', source: 'start-dir',
    });
    expect(result.primary?.workspaceMembers).toEqual([{ dir: path.join(root, 'apps/web'), name: 'web' }]);
  });

  it('prefers pnpm-workspace.yaml over a stray package-lock.json', () => {
    writeJson('package.json', { name: 'root' });
    write('pnpm-workspace.yaml', 'packages:\n  - "packages/*"\n');
    write('package-lock.json');
    writeJson('packages/a/package.json', { name: 'a' });

    const result = resolveProjectRoots(path.join(root, 'packages/a'));

    expect(result.primary).toMatchObject({
      dir: path.join(root, 'packages/a'), workspaceRoot: root, workspaceKind: 'pnpm', source: 'start-dir',
    });
    expect(result.primary?.workspaceMembers).toEqual([{ dir: path.join(root, 'packages/a'), name: 'a' }]);
  });

  it('detects bun workspaces from bun.lock', () => {
    writeJson('package.json', { name: 'root', workspaces: ['packages/*'] });
    write('bun.lock');

    const result = resolveProjectRoots(root);

    expect(result.primary).toMatchObject({ dir: root, workspaceRoot: root, workspaceKind: 'bun', source: 'start-dir' });
    expect(result.primary?.workspaceMembers).toEqual([]);
  });

  it('detects lerna with an npmClient and no lockfile', () => {
    writeJson('package.json', { name: 'root' });
    writeJson('lerna.json', { npmClient: 'yarn', packages: ['modules/*'] });
    writeJson('modules/x/package.json', { name: 'x' });

    const result = resolveProjectRoots(root);

    expect(result.primary).toMatchObject({
      dir: root, workspaceRoot: root, workspaceKind: 'lerna', lernaNpmClient: 'yarn', source: 'start-dir',
    });
    expect(result.primary?.workspaceMembers).toEqual([{ dir: path.join(root, 'modules/x'), name: 'x' }]);
  });

  it('takes lerna members from package.json workspaces when useWorkspaces is set', () => {
    writeJson('package.json', { name: 'root', workspaces: ['pkgs/*'] });
    writeJson('lerna.json', { useWorkspaces: true });
    writeJson('pkgs/y/package.json', { name: 'y' });

    const result = resolveProjectRoots(root);

    expect(result.primary).toMatchObject({ dir: root, workspaceRoot: root, workspaceKind: 'lerna', source: 'start-dir' });
    expect(result.primary?.workspaceMembers).toEqual([{ dir: path.join(root, 'pkgs/y'), name: 'y' }]);
  });

  it('detects a Deno workspace from deno.json', () => {
    writeJson('deno.json', { workspace: ['./svc'] });
    writeJson('svc/deno.json', { name: '@scope/svc' });

    const result = resolveProjectRoots(root);

    expect(result.primary).toMatchObject({
      ecosystem: 'node', dir: root, workspaceRoot: root, workspaceKind: 'deno', source: 'start-dir',
    });
    expect(result.primary?.workspaceMembers).toEqual([{ dir: path.join(root, 'svc'), name: '@scope/svc' }]);
  });

  it('resolves a nested member to the outermost workspace root', () => {
    writeJson('package.json', { name: 'outer', workspaces: ['packages/*'] });
    write('yarn.lock');
    writeJson('packages/inner/package.json', { name: 'inner', workspaces: ['libs/*'] });
    writeJson('packages/inner/libs/leaf/package.json', { name: 'leaf' });

    const result = resolveProjectRoots(path.join(root, 'packages/inner/libs/leaf'));

    expect(result.primary).toMatchObject({
      dir: path.join(root, 'packages/inner/libs/leaf'),
      workspaceRoot: root,
      workspaceKind: 'yarn',
      source: 'start-dir',
    });
    expect(result.primary?.workspaceMembers).toEqual([{ dir: path.join(root, 'packages/inner'), name: 'inner' }]);
  });

  it('keeps a workspace with no lockfile and no packageManager as a workspace root', () => {
    writeJson('package.json', { name: 'root', workspaces: ['packages/*'] });
    writeJson('packages/a/package.json', { name: 'a' });

    const result = resolveProjectRoots(path.join(root, 'packages/a'));

    expect(result.primary).toMatchObject({
      dir: path.join(root, 'packages/a'), workspaceRoot: root, workspaceKind: 'npm', source: 'start-dir',
    });
    expect(result.primary?.workspaceMembers).toEqual([{ dir: path.join(root, 'packages/a'), name: 'a' }]);
  });

  it('scans children when the root has no manifest and picks the unique Node child as primary', () => {
    writeJson('frontend/package.json', { name: 'frontend' });
    write('frontend/package-lock.json');
    write('api/pyproject.toml');
    write('api/uv.lock');

    const result = resolveProjectRoots(root);

    expect(result.projects.map(p => [p.ecosystem, path.basename(p.dir), p.source])).toEqual([
      ['python', 'api', 'child-dir'],
      ['node', 'frontend', 'child-dir'],
    ]);
    expect(result.primary).toMatchObject({ ecosystem: 'node', dir: path.join(root, 'frontend') });
  });

  it('lists two JS children and never auto-picks one', () => {
    writeJson('a/package.json', { name: 'a' });
    writeJson('b/package.json', { name: 'b' });

    const result = resolveProjectRoots(root);

    expect(result.projects).toHaveLength(2);
    expect(result.projects.map(p => [p.dir, p.source])).toEqual([
      [path.join(root, 'a'), 'child-dir'],
      [path.join(root, 'b'), 'child-dir'],
    ]);
    expect(result.primary).toBeNull();
  });

  it('picks the unique Node child even when two Python children share an ecosystem', () => {
    writeJson('web/package.json', { name: 'web' });
    write('svc-a/pyproject.toml');
    write('svc-b/pyproject.toml');

    const result = resolveProjectRoots(root);

    expect(result.projects).toHaveLength(3);
    expect(result.primary).toMatchObject({ ecosystem: 'node', dir: path.join(root, 'web'), source: 'child-dir' });
  });

  it('expands ** members at any depth, skips skipped dirs and ignores globs that escape the root', () => {
    writeJson('package.json', { name: 'root', workspaces: ['libs/**', 'node_modules/pkg', '../outside'], packageManager: 'npm@10.0.0' });
    writeJson('libs/a/package.json', { name: 'a' });
    writeJson('libs/deep/b/package.json', { name: 'b' });
    writeJson('node_modules/pkg/package.json', { name: 'pkg' });

    const result = resolveProjectRoots(root);

    expect(result.primary).toMatchObject({ dir: root, source: 'start-dir', workspaceRoot: root, workspaceKind: 'npm' });
    expect(result.primary?.workspaceMembers?.map(m => m.name)).toEqual(['a', 'b']);
  });

  it('supports negated globs and wildcards inside a path segment', () => {
    writeJson('package.json', { name: 'root', workspaces: ['pkgs/app-*', '!pkgs/app-old'], packageManager: 'npm@10.0.0' });
    writeJson('pkgs/app-new/package.json', { name: 'new' });
    writeJson('pkgs/app-old/package.json', { name: 'old' });
    writeJson('pkgs/lib/package.json', { name: 'lib' });

    const result = resolveProjectRoots(root);

    expect(result.primary?.workspaceMembers).toEqual([{ dir: path.join(root, 'pkgs/app-new'), name: 'new' }]);
  });

  it('returns no projects and a null primary for an empty directory', () => {
    const result = resolveProjectRoots(root);

    expect(result.projects).toHaveLength(0);
    expect(result.primary).toBeNull();
  });
});
