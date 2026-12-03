import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { detectPackageManager, detectRepoConventions, formatRepoConventionsPromptSection, resolvePackageManager } from './detect-repo-conventions';

let root: string;

const write = (relativePath: string, content = ''): void => {
  const full = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
};

const writeJson = (relativePath: string, value: unknown): void => write(relativePath, JSON.stringify(value));

describe('detectRepoConventions in poly repos', () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-conv-'));
    fs.mkdirSync(path.join(root, '.git'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('yarn workspace package', () => {
    beforeEach(() => {
      writeJson('package.json', { name: 'root', workspaces: ['packages/*'], packageManager: 'yarn@1.22.22' });
      write('yarn.lock');
      write('.nvmrc', '999.0.0');
      writeJson('packages/fe/package.json', { name: '@app/fe', dependencies: { react: '^18' } });
      writeJson('packages/be/package.json', { name: '@app/be' });
    });

    it('uses the workspace root package manager and records why', () => {
      const conventions = detectRepoConventions(path.join(root, 'packages/fe'));

      expect(conventions).toMatchObject({
        packageManager: 'yarn',
        packageManagerSource: 'workspace-root',
        projectRoot: path.join(root, 'packages/fe'),
        workspaceRoot: root,
        workspaceKind: 'yarn',
      });
      expect(conventions.keyDependencies).toContain('react');
    });

    it('warns when the workspace root .nvmrc asks for another Node', () => {
      const conventions = detectRepoConventions(path.join(root, 'packages/fe'));

      expect(conventions.toolchainWarnings).toEqual([
        expect.stringContaining(`${path.join(root, '.nvmrc')} asks for 999.0.0`),
      ]);
    });

    it('prints workspace, project root and the per-kind script form in the prompt section', () => {
      const section = formatRepoConventionsPromptSection(detectRepoConventions(root), 'activity-ranker');

      expect(section).toContain('- Package manager: yarn (source: lockfile)');
      expect(section).toContain('yarn workspace <name> <script>');
      expect(section).toContain('@app/fe');
    });
  });

  describe('poly repo without a root manifest', () => {
    beforeEach(() => {
      writeJson('frontend/package.json', { name: 'frontend', dependencies: { react: '^18' } });
      write('frontend/package-lock.json');
      write('api/pyproject.toml', '[tool.ruff]');
      write('api/uv.lock');
    });

    it('resolves the JS child with npm from the child dir and lists the Python sibling', () => {
      const conventions = detectRepoConventions(root);

      expect(conventions).toMatchObject({
        language: 'javascript',
        packageManager: 'npm',
        packageManagerSource: 'child-dir',
        projectRoot: path.join(root, 'frontend'),
        siblingProjects: [{ dir: path.join(root, 'api'), ecosystem: 'python' }],
      });
    });

    it('prints one sibling line per sibling project', () => {
      const section = formatRepoConventionsPromptSection(detectRepoConventions(root), 'flagsmith');

      expect(section).toContain(`- Sibling project: ${path.join(root, 'api')} (python)`);
    });
  });

  describe('non-Node primary project', () => {
    it('reads package manager evidence from the primary project directory', () => {
      write('svc/pyproject.toml', '[tool.ruff]');
      write('svc/yarn.lock');

      expect(resolvePackageManager(root)).toMatchObject({ packageManager: 'yarn', source: 'lockfile' });
    });
  });

  describe('standalone project with no other signals', () => {
    it('prints no conventions section', () => {
      writeJson('package.json', { name: 'solo' });

      const section = formatRepoConventionsPromptSection(detectRepoConventions(root), 'solo');

      expect(section).toBe('');
    });
  });

  describe('directory with no project', () => {
    it('prints a reason instead of an empty section', () => {
      const section = formatRepoConventionsPromptSection(detectRepoConventions(root), 'empty');

      expect(section).toContain('No project manifest was found under this directory');
    });
  });

  describe('ambiguous children', () => {
    it('keeps language unknown, lists the candidates and says no project was chosen', () => {
      writeJson('a/package.json', { name: 'a' });
      writeJson('b/package.json', { name: 'b' });

      const conventions = detectRepoConventions(root);
      const section = formatRepoConventionsPromptSection(conventions, 'multi');

      expect(conventions.language).toBe('unknown');
      expect(conventions.siblingProjects).toHaveLength(2);
      expect(section).toContain('No single project was chosen');
    });
  });

  describe('package manager source', () => {
    const writeLockedPnpm = (): void => {
      writeJson('package.json', {});
      write('pnpm-lock.yaml');
    };
    const writeDenoLock = (): void => {
      writeJson('package.json', {});
      write('deno.lock');
    };

    it.each([
      ['lockfile', writeLockedPnpm, 'pnpm', 'lockfile'],
      ['packageManager field', () => writeJson('package.json', { packageManager: 'bun@1.1.0' }), 'bun', 'packageManager-field'],
      ['fallback', () => writeJson('package.json', {}), 'npm', 'fallback'],
      ['deno.lock', writeDenoLock, 'deno', 'lockfile'],
      ['deno.json alone', () => write('deno.json', '{}'), 'deno', 'lockfile'],
    ])('resolves %s', (_label, arrange, packageManager, source) => {
      arrange();

      expect(resolvePackageManager(root)).toMatchObject({ packageManager, source });
    });

    it('prefers pnpm over a stray package-lock.json in a pnpm workspace', () => {
      writeJson('package.json', { name: 'root' });
      write('pnpm-workspace.yaml', 'packages:\n  - "packages/*"\n');
      write('package-lock.json');
      writeJson('packages/a/package.json', { name: 'a' });

      expect(detectPackageManager(path.join(root, 'packages/a'))).toBe('pnpm');
    });

    it('reports fallback for a workspace with no lockfile and no packageManager field', () => {
      writeJson('package.json', { name: 'root', workspaces: ['packages/*'] });
      writeJson('packages/a/package.json', { name: 'a' });

      expect(resolvePackageManager(path.join(root, 'packages/a'))).toMatchObject({
        packageManager: 'npm', source: 'fallback',
      });
    });

    it('resolves a Yarn Berry workspace to yarn even with a stray package-lock.json', () => {
      writeJson('package.json', { name: 'root', workspaces: ['packages/*'] });
      write('.yarnrc.yml');
      write('package-lock.json');
      writeJson('packages/a/package.json', { name: 'a' });

      expect(detectPackageManager(path.join(root, 'packages/a'))).toBe('yarn');
    });

    it('uses the lerna npmClient when there is no lockfile', () => {
      writeJson('package.json', { name: 'root' });
      writeJson('lerna.json', { npmClient: 'yarn' });

      expect(detectPackageManager(root)).toBe('yarn');
    });
  });
});
