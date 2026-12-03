import * as fs from 'node:fs';
import * as path from 'node:path';
import * as YAML from 'yaml';
import { buildSkipDirs } from './walk-dir';
import { readDirEntries } from './read-dir-entries';

const listEntries = (dir: string): fs.Dirent[] => {
  const entries: unknown = readDirEntries(dir);
  return Array.isArray(entries) ? (entries as fs.Dirent[]) : [];
};

export type ProjectEcosystem = 'node' | 'python' | 'go' | 'terraform';
export type WorkspaceKind = 'pnpm' | 'yarn' | 'npm' | 'bun' | 'lerna' | 'deno';
export type ProjectSource = 'start-dir' | 'ancestor' | 'child-dir';
export type LernaNpmClient = 'npm' | 'yarn' | 'pnpm';

export interface WorkspaceMember {
  dir: string;
  name: string;
}

export interface ProjectRoot {
  dir: string;
  ecosystem: ProjectEcosystem;
  source: ProjectSource;
  workspaceRoot?: string;
  workspaceKind?: WorkspaceKind;
  yarnBerry?: boolean;
  lernaNpmClient?: LernaNpmClient;
  workspaceMembers?: WorkspaceMember[];
}

export interface ProjectRoots {
  gitRoot: string;
  projects: ProjectRoot[];
  primary: ProjectRoot | null;
}

interface WorkspaceInfo {
  kind: WorkspaceKind;
  yarnBerry: boolean;
  globs: string[];
  lernaNpmClient?: LernaNpmClient;
}

const nodeManifests = ['package.json', 'deno.json', 'deno.jsonc'];
const pythonManifests = ['pyproject.toml', 'setup.py', 'requirements.txt'];
const lernaNpmClients: readonly string[] = ['npm', 'yarn', 'pnpm'];

const exists = (...segments: string[]): boolean => {
  try {
    return fs.existsSync(path.join(...segments));
  } catch {
    return false;
  }
};

const readJsonObject = (filePath: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const asStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

const workspaceGlobsOf = (workspaces: unknown): string[] =>
  Array.isArray(workspaces)
    ? asStringArray(workspaces)
    : asStringArray((workspaces as { packages?: unknown } | undefined)?.packages);

const hasTerraformFiles = (dir: string): boolean => {
  try {
    return fs.readdirSync(dir).some(entry => entry.endsWith('.tf'));
  } catch {
    return false;
  }
};

const manifestEcosystems = (dir: string): ProjectEcosystem[] => {
  const found: ProjectEcosystem[] = [];
  if (nodeManifests.some(m => exists(dir, m))) found.push('node');
  if (pythonManifests.some(m => exists(dir, m))) found.push('python');
  if (exists(dir, 'go.mod')) found.push('go');
  if (hasTerraformFiles(dir)) found.push('terraform');
  return found;
};

const readPnpmWorkspace = (dir: string): WorkspaceInfo | null => {
  if (!exists(dir, 'pnpm-workspace.yaml')) return null;
  try {
    const parsed = YAML.parse(fs.readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf-8')) as
      | { packages?: unknown }
      | null;
    const globs = asStringArray(parsed?.packages);
    return globs.length > 0 ? { kind: 'pnpm', yarnBerry: false, globs } : null;
  } catch {
    return null;
  }
};

const readDenoWorkspace = (dir: string): WorkspaceInfo | null => {
  for (const file of ['deno.json', 'deno.jsonc']) {
    const globs = asStringArray(readJsonObject(path.join(dir, file))?.['workspace']);
    if (globs.length > 0) return { kind: 'deno', yarnBerry: false, globs };
  }
  return null;
};

const resolveLernaGlobs = (lerna: Record<string, unknown>, pkgGlobs: string[]): string[] => {
  const explicit = asStringArray(lerna['packages']);
  const useWorkspaces = lerna['useWorkspaces'] === true;
  if (explicit.length > 0 && !useWorkspaces) return explicit;
  return useWorkspaces || lerna['packages'] === undefined ? pkgGlobs : [];
};

const readLernaWorkspace = (dir: string, pkg: Record<string, unknown> | null): WorkspaceInfo | null => {
  const lerna = readJsonObject(path.join(dir, 'lerna.json'));
  if (!lerna) return null;
  const globs = resolveLernaGlobs(lerna, workspaceGlobsOf(pkg?.['workspaces']));
  const client = lerna['npmClient'];
  const lernaNpmClient = typeof client === 'string' && lernaNpmClients.includes(client) ? client : undefined;
  return {
    kind: 'lerna',
    yarnBerry: false,
    globs: globs.length > 0 ? globs : ['packages/*'],
    lernaNpmClient: lernaNpmClient as LernaNpmClient | undefined,
  };
};

const declaredManagerStartsWith = (pkg: Record<string, unknown> | null, name: string): boolean =>
  typeof pkg?.['packageManager'] === 'string' && pkg['packageManager'].startsWith(name);

const readPackageJsonWorkspace = (dir: string, pkg: Record<string, unknown> | null): WorkspaceInfo | null => {
  const globs = workspaceGlobsOf(pkg?.['workspaces']);
  if (globs.length === 0) return null;
  const yarnBerry = exists(dir, '.yarnrc.yml');
  if (yarnBerry || exists(dir, 'yarn.lock') || declaredManagerStartsWith(pkg, 'yarn')) {
    return { kind: 'yarn', yarnBerry, globs };
  }
  if (exists(dir, 'package-lock.json') || declaredManagerStartsWith(pkg, 'npm')) {
    return { kind: 'npm', yarnBerry: false, globs };
  }
  if (exists(dir, 'bun.lockb') || exists(dir, 'bun.lock')) return { kind: 'bun', yarnBerry: false, globs };
  return null;
};

const readWorkspaceInfo = (dir: string): WorkspaceInfo | null => {
  const pkg = readJsonObject(path.join(dir, 'package.json'));
  const lockedWorkspace = readPnpmWorkspace(dir) ?? readPackageJsonWorkspace(dir, pkg);
  if (lockedWorkspace) return lockedWorkspace;
  const orchestrated = readLernaWorkspace(dir, pkg) ?? readDenoWorkspace(dir);
  if (orchestrated) return orchestrated;
  const globs = workspaceGlobsOf(pkg?.['workspaces']);
  return globs.length > 0 ? { kind: 'npm', yarnBerry: false, globs } : null;
};

const childDirs = (base: string, skipDirs: Set<string>): string[] =>
  listEntries(base)
    .filter(e => e.isDirectory() && !e.name.startsWith('.') && !skipDirs.has(e.name))
    .map(e => path.join(base, e.name));

const descendantDirs = (base: string, skipDirs: Set<string>): string[] =>
  childDirs(base, skipDirs).flatMap(dir => [dir, ...descendantDirs(dir, skipDirs)]);

const segmentPattern = (segment: string): RegExp =>
  new RegExp(`^${segment.split('*').map(part => part.replaceAll(/[$()+.?[\\\]^{|}]/g, String.raw`\$&`)).join('.*')}$`);

const expandSegment = (base: string, segment: string, skipDirs: Set<string>): string[] => {
  if (segment === '.' || segment === '') return [base];
  if (segment === '**') return [base, ...descendantDirs(base, skipDirs)];
  if (segment === '*') return childDirs(base, skipDirs);
  if (segment.includes('*')) {
    const pattern = segmentPattern(segment);
    return childDirs(base, skipDirs).filter(dir => pattern.test(path.basename(dir)));
  }
  return segment === '..' || skipDirs.has(segment) ? [] : [path.join(base, segment)];
};

const expandGlobSegments = (bases: string[], segments: string[], skipDirs: Set<string>): string[] => {
  if (segments.length === 0) return bases;
  const [head, ...rest] = segments;
  const next = bases.flatMap(base => expandSegment(base, head, skipDirs));
  return expandGlobSegments(next, rest, skipDirs);
};

const readPackageName = (dir: string): string | null => {
  for (const file of nodeManifests) {
    const name = readJsonObject(path.join(dir, file))?.['name'];
    if (typeof name === 'string') return name;
  }
  return exists(dir, 'package.json') || exists(dir, 'deno.json') || exists(dir, 'deno.jsonc')
    ? path.basename(dir)
    : null;
};

const expandWorkspaceMembers = (workspaceRoot: string, globs: string[]): WorkspaceMember[] => {
  const skipDirs = buildSkipDirs(workspaceRoot);
  const expand = (glob: string): string[] => expandGlobSegments([workspaceRoot], glob.split('/'), skipDirs);
  const excluded = new Set(globs.filter(glob => glob.startsWith('!')).flatMap(glob => expand(glob.slice(1))));
  const dirs = globs.filter(glob => !glob.startsWith('!')).flatMap(expand);
  const unique = [...new Set(dirs)]
    .filter(dir => isWithin(dir, workspaceRoot) && !excluded.has(dir))
    .sort((a, b) => a.localeCompare(b));
  return unique.flatMap(dir => {
    const name = readPackageName(dir);
    return name === null ? [] : [{ dir, name }];
  });
};

const findGitRoot = (startDir: string): string => {
  let current = startDir;
  for (;;) {
    if (exists(current, '.git')) return current;
    const parent = path.dirname(current);
    if (parent === current) return startDir;
    current = parent;
  }
};

const isWithin = (dir: string, ancestor: string): boolean => {
  const relative = path.relative(ancestor, dir);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};

const ancestorsUpTo = (dir: string, gitRoot: string): string[] => {
  const ancestors: string[] = [];
  let current = dir;
  while (current !== gitRoot && isWithin(current, gitRoot)) {
    current = path.dirname(current);
    ancestors.push(current);
  }
  return ancestors;
};

const containsProject = (workspaceRoot: string, info: WorkspaceInfo, dir: string): boolean =>
  expandWorkspaceMembers(workspaceRoot, info.globs).some(member => dir === member.dir || isWithin(dir, member.dir));

interface AncestorWorkspace {
  ancestor: string;
  info: WorkspaceInfo;
}

const findOutermostWorkspaceRoot = (dir: string, gitRoot: string): AncestorWorkspace | undefined =>
  ancestorsUpTo(dir, gitRoot)
    .flatMap(ancestor => {
      const info = readWorkspaceInfo(ancestor);
      return info && containsProject(ancestor, info, dir) ? [{ ancestor, info }] : [];
    })
    .at(-1);

const buildNodeProject = (dir: string, source: ProjectSource, gitRoot: string): ProjectRoot => {
  const own = readWorkspaceInfo(dir);
  const outermost = findOutermostWorkspaceRoot(dir, gitRoot);
  const info = outermost?.info ?? own;
  const workspaceRoot = outermost?.ancestor ?? (own ? dir : undefined);
  if (!info || !workspaceRoot) return { dir, ecosystem: 'node', source };
  return {
    dir, ecosystem: 'node', source, workspaceRoot,
    workspaceKind: info.kind,
    yarnBerry: info.kind === 'yarn' ? info.yarnBerry : undefined,
    lernaNpmClient: info.lernaNpmClient,
    workspaceMembers: expandWorkspaceMembers(workspaceRoot, info.globs),
  };
};

const buildProjects = (dir: string, source: ProjectSource, gitRoot: string): ProjectRoot[] =>
  manifestEcosystems(dir).map(ecosystem =>
    ecosystem === 'node' ? buildNodeProject(dir, source, gitRoot) : { dir, ecosystem, source },
  );

const pickPrimary = (projects: ProjectRoot[]): ProjectRoot | null => {
  const nodeProjects = projects.filter(p => p.ecosystem === 'node');
  if (nodeProjects.length > 0) return nodeProjects.length === 1 ? nodeProjects[0] : null;
  return projects.length === 1 ? projects[0] : null;
};

const scanChildren = (startDir: string, gitRoot: string): ProjectRoot[] => {
  const skipDirs = buildSkipDirs(startDir);
  return listEntries(startDir)
    .filter(e => e.isDirectory() && !e.name.startsWith('.') && !skipDirs.has(e.name))
    .map(e => e.name)
    .sort((a, b) => a.localeCompare(b))
    .flatMap(name => buildProjects(path.join(startDir, name), 'child-dir', gitRoot));
};

const findNearestManifestAncestor = (startDir: string, gitRoot: string): string | undefined =>
  ancestorsUpTo(startDir, gitRoot).find(ancestor => manifestEcosystems(ancestor).length > 0);

const preferNodeProject = (projects: ProjectRoot[]): ProjectRoot | null =>
  projects.find(p => p.ecosystem === 'node') ?? projects[0] ?? null;

/**
 * Resolve the project directories, workspace roots and sibling projects around a directory.
 *
 * @param startDir - Directory a command was started from or a repository root
 * @returns The git root, every project found, and the single primary project when unambiguous
 */
export const resolveProjectRoots = (startDir: string): ProjectRoots => {
  const gitRoot = findGitRoot(startDir);
  const hasOwnManifest = manifestEcosystems(startDir).length > 0;
  const ownDirSource = hasOwnManifest ? startDir : findNearestManifestAncestor(startDir, gitRoot);
  if (ownDirSource) {
    const projects = buildProjects(ownDirSource, hasOwnManifest ? 'start-dir' : 'ancestor', gitRoot);
    return { gitRoot, projects, primary: preferNodeProject(projects) };
  }
  const projects = scanChildren(startDir, gitRoot);
  return { gitRoot, projects, primary: pickPrimary(projects) };
};
