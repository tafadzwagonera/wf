import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PackageManager } from '../types/detection.schema';
import { isParseableRange, satisfiesVersionRange } from './satisfies-version-range';
import { readInstalledPackageManagerVersion } from './verify-package-manager';

export interface ToolchainWarningParams {
  projectDir: string;
  workspaceRoot?: string;
  packageManager: PackageManager;
  nodeVersion?: string;
  readPackageManagerVersion?: (packageManager: PackageManager, cwd: string) => string | null;
}

const readText = (filePath: string): string | null => {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
};

const readEngines = (dir: string): Record<string, unknown> => {
  const raw = readText(path.join(dir, 'package.json'));
  if (raw === null) return {};
  try {
    const engines = (JSON.parse(raw) as { engines?: unknown }).engines;
    return engines && typeof engines === 'object' ? (engines as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const readToolVersionsNode = (dir: string): string | null => {
  const raw = readText(path.join(dir, '.tool-versions'));
  const line = raw?.split('\n').map(l => l.trim().split(/\s+/)).find(([tool]) => tool === 'nodejs' || tool === 'node');
  return line?.[1] ?? null;
};

export const readNodeVersionRequests = (dir: string): Array<{ source: string; range: string }> => {
  const requests: Array<{ source: string; range: string }> = [];
  for (const file of ['.nvmrc', '.node-version']) {
    const raw = readText(path.join(dir, file))?.trim();
    if (raw) requests.push({ source: path.join(dir, file), range: raw });
  }
  const toolVersions = readToolVersionsNode(dir);
  if (toolVersions) requests.push({ source: path.join(dir, '.tool-versions'), range: toolVersions });
  return requests;
};

const nodeWarnings = (dir: string, nodeVersion: string): string[] => {
  const engines = readEngines(dir);
  const requests = readNodeVersionRequests(dir);
  if (typeof engines['node'] === 'string') requests.push({ source: `${path.join(dir, 'package.json')} engines.node`, range: engines['node'] });
  return requests
    .filter(({ range }) => /^[v\d><=^~*x|\s.\w-]+$/i.test(range) && !/^(?:lts|node|stable|latest|system)/i.test(range))
    .filter(({ range }) => /\d/.test(range) && isParseableRange(range))
    .filter(({ range }) => !satisfiesVersionRange(nodeVersion, range))
    .map(({ source, range }) => `Node ${nodeVersion} is running but ${source} asks for ${range}`);
};

const packageManagerWarnings = (params: ToolchainWarningParams, dir: string): string[] => {
  const range = readEngines(dir)[params.packageManager];
  if (typeof range !== 'string') return [];
  const readVersion = params.readPackageManagerVersion ?? readInstalledPackageManagerVersion;
  const installed = readVersion(params.packageManager, dir);
  if (installed === null || satisfiesVersionRange(installed, range)) return [];
  const source = `${path.join(dir, 'package.json')} engines.${params.packageManager}`;
  return [`${params.packageManager} ${installed} is installed but ${source} asks for ${range}`];
};

/**
 * Compare declared Node and package manager versions with what is installed.
 *
 * @param params - Project and workspace directories to read, plus the package manager in use
 * @returns One warning per mismatch; mismatches are advisory and never block a run
 */
export const collectToolchainWarnings = (params: ToolchainWarningParams): string[] => {
  const nodeVersion = params.nodeVersion ?? process.version;
  const dirs = [...new Set([params.projectDir, params.workspaceRoot].filter((d): d is string => Boolean(d)))];
  return dirs.flatMap(dir => [...nodeWarnings(dir, nodeVersion), ...packageManagerWarnings(params, dir)]);
};
