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

  describe('workspace package detection from the workspace root', () => {
    const writeMembers = (): void => {
      writeJson('packages/be/package.json', {
        name: '@app/be', dependencies: { '@nestjs/core': '^10', express: '^4' },
      });
      writeJson('packages/fe/package.json', { name: '@app/fe', dependencies: { nuxt: '^3', vue: '^3' } });
      writeJson('packages/next/package.json', { name: '@app/next', dependencies: { next: '^14' } });
    };

    const expectPackages = (conventions: ReturnType<typeof detectRepoConventions>): void => {
      expect(conventions.workspacePackages?.map(({ name, frameworks, keyDependencies }) => (
        { name, frameworks, keyDependencies }
      ))).toEqual([
        { name: '@app/be', frameworks: ['NestJS'], keyDependencies: ['@nestjs/core', 'express'] },
        { name: '@app/fe', frameworks: ['Nuxt'], keyDependencies: ['vue'] },
        { name: '@app/next', frameworks: ['Next.js'], keyDependencies: ['next'] },
      ]);
      expect(conventions.frameworks).toEqual(['NestJS', 'Next.js', 'Nuxt']);
    };

    it('detects frameworks per package for array-form workspaces', () => {
      writeJson('package.json', { name: 'root', workspaces: ['packages/*'] });
      writeMembers();

      expectPackages(detectRepoConventions(root));
    });

    it('detects frameworks per package for object-form workspaces', () => {
      writeJson('package.json', { name: 'root', workspaces: { packages: ['packages/*'] } });
      writeMembers();

      expectPackages(detectRepoConventions(root));
    });

    it('detects frameworks per package for pnpm workspaces', () => {
      writeJson('package.json', { name: 'root' });
      write('pnpm-workspace.yaml', 'packages:\n  - "packages/*"\n');
      writeMembers();

      expectPackages(detectRepoConventions(root));
    });

    it('records a design system only for the package with a UI environment', () => {
      writeJson('package.json', { name: 'root', workspaces: ['packages/*'] });
      writeMembers();
      write('packages/fe/tailwind.config.js', 'module.exports = {};\n');
      write('packages/fe/pages/index.vue', '<template><div /></template>\n');

      const packages = detectRepoConventions(root).workspacePackages ?? [];

      expect(packages.find(pkg => pkg.name === '@app/fe')?.designSystem?.hasUiEnvironment).toBe(true);
      expect(packages.find(pkg => pkg.name === '@app/be')).toBeDefined();
      expect(packages.find(pkg => pkg.name === '@app/be')?.designSystem).toBeUndefined();
    });

    it('reports empty framework lists when members have no framework dependencies', () => {
      writeJson('package.json', { name: 'root', workspaces: ['packages/*'] });
      writeJson('packages/a/package.json', { name: 'a' });
      writeJson('packages/b/package.json', { name: 'b' });

      const conventions = detectRepoConventions(root);

      expect(conventions.workspacePackages?.map(pkg => pkg.frameworks)).toEqual([[], []]);
      expect(conventions.frameworks).toEqual([]);
    });

    it('does not build workspace packages when detection starts inside a member', () => {
      writeJson('package.json', { name: 'root', workspaces: ['packages/*'] });
      writeMembers();

      const conventions = detectRepoConventions(path.join(root, 'packages/be'));

      expect(conventions.workspacePackages).toBeUndefined();
      expect(conventions.frameworks).toEqual(['NestJS']);
    });

    it('keeps Express in the root union when another member is a pure Express app', () => {
      writeJson('package.json', { name: 'root', workspaces: ['packages/*'] });
      writeMembers();
      writeJson('packages/api/package.json', { name: '@app/api', dependencies: { express: '^4' } });

      const conventions = detectRepoConventions(root);

      const packages = conventions.workspacePackages ?? [];
      expect(packages.find(pkg => pkg.name === '@app/api')?.frameworks).toEqual(['Express']);
      expect(packages.find(pkg => pkg.name === '@app/be')?.frameworks).toEqual(['NestJS']);
      expect(conventions.frameworks).toEqual(['NestJS', 'Express', 'Next.js', 'Nuxt']);
    });

    it('leaves the root key dependencies and design system as they are without members', () => {
      writeJson('package.json', { name: 'root', workspaces: ['packages/*'], dependencies: { react: '^18' } });
      writeMembers();
      const withMembers = detectRepoConventions(root);
      fs.rmSync(path.join(root, 'packages'), { recursive: true, force: true });
      const withoutMembers = detectRepoConventions(root);

      expect(withMembers.keyDependencies).toEqual(withoutMembers.keyDependencies);
      expect(withMembers.designSystem).toEqual(withoutMembers.designSystem);
      expect(withoutMembers.workspacePackages).toBeUndefined();
    });

    it('prints a formatter line only inside the package whose formatter differs from the root', () => {
      writeJson('package.json', { name: 'root', workspaces: ['packages/*'] });
      write('.prettierrc', JSON.stringify({ semi: true }));
      writeMembers();
      write('packages/fe/.prettierrc', JSON.stringify({ semi: false }));

      const section = formatRepoConventionsPromptSection(detectRepoConventions(root), 'activity-ranker');
      const beBlock = section.split('- Workspace package @app/fe')[0];
      const feBlock = section.split('- Workspace package @app/fe')[1].split('- Workspace package @app/next')[0];

      expect(beBlock).not.toContain('  - Formatter:');
      expect(feBlock).toContain('  - Formatter:');
    });

    it('prints a linter line only inside the package whose linter differs from the root', () => {
      writeJson('package.json', {
        name: 'root', workspaces: ['packages/*'], eslintConfig: { rules: { semi: 'error' } },
      });
      writeMembers();
      writeJson('packages/fe/package.json', {
        name: '@app/fe', dependencies: { nuxt: '^3', vue: '^3' }, eslintConfig: { rules: { semi: 'off' } },
      });

      const section = formatRepoConventionsPromptSection(detectRepoConventions(root), 'activity-ranker');
      const beBlock = section.split('- Workspace package @app/fe')[0];
      const feBlock = section.split('- Workspace package @app/fe')[1].split('- Workspace package @app/next')[0];

      expect(beBlock).not.toContain('  - Linter:');
      expect(feBlock).toContain('  - Linter:');
    });

    it('falls back to the root linter when a package has no linter config', () => {
      writeJson('package.json', {
        name: 'root', workspaces: ['packages/*'], eslintConfig: { rules: { semi: 'error' } },
      });
      writeMembers();

      const packages = detectRepoConventions(root).workspacePackages ?? [];

      expect(packages.find(pkg => pkg.name === '@app/be')?.linter).toEqual({
        tool: 'eslint', keyRules: { semi: 'error' },
      });
    });

    it('does not report Express for a package that lists express only in devDependencies', () => {
      writeJson('package.json', { name: 'root', workspaces: ['packages/*'] });
      writeMembers();
      writeJson('packages/tools/package.json', { name: '@app/tools', devDependencies: { express: '^4' } });

      const conventions = detectRepoConventions(root);

      expect(conventions.workspacePackages?.find(pkg => pkg.name === '@app/tools')?.frameworks).toEqual([]);
      expect(conventions.frameworks).toEqual(['NestJS', 'Next.js', 'Nuxt']);
    });
  });
});
