import * as fs from 'node:fs';
import * as path from 'node:path';
import { UI_SERVE_DEFAULT_PORT } from '../common/constant';
import { resolveUrlPort, type WfReviewUiConfig, type WfReviewVerifyUiConfig } from '../common/types/config.schema';
import { getPackageManagerChoice } from '../common/utils/package-manager-run-state';
import { resolveProjectRoots } from '../common/utils/resolve-project-roots';
import {
  detectPackageManager,
  packageManagerScriptArgSeparator,
  type PackageManager,
} from '../common/utils/detect-repo-conventions';

export interface ResolvedUiServe {
  command: string;
  cwd: string;
  port: number;
  url: string;
  env: { PORT: string };
}

export type EnabledVerifyUiConfig = Exclude<WfReviewVerifyUiConfig, false>;

export type UiServeResolution = { ok: true; value: ResolvedUiServe } | { ok: false; reason: string };

const MISSING_DEV_SCRIPT_MESSAGE = 'add a dev script or set stages.review.verifyUi.serve.command';

const BARE_PORT_PLACEHOLDER = /(?<!\$)\{port\}/;
const BARE_PORT_MESSAGE = 'serve.command contains {port}; use ${port} instead';

const resolveServeDir = (repoDir: string): string => {
  const { primary } = resolveProjectRoots(repoDir);
  return primary?.ecosystem === 'node' ? primary.dir : repoDir;
};

const readDevEntry = (file: string, key: 'scripts' | 'tasks'): boolean => {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, Record<string, unknown> | undefined>;
    return typeof parsed[key]?.dev === 'string';
  } catch {
    return false;
  }
};

const hasDevScript = (serveDir: string): boolean =>
  readDevEntry(path.join(serveDir, 'package.json'), 'scripts')
  || ['deno.json', 'deno.jsonc'].some(file => readDevEntry(path.join(serveDir, file), 'tasks'));

const devRunners: Partial<Record<PackageManager, string>> = { npm: 'npm run dev', deno: 'deno task dev' };

const buildDefaultCommand = (pm: PackageManager, port: number): string =>
  `${devRunners[pm] ?? `${pm} dev`}${packageManagerScriptArgSeparator(pm)}--port ${port}`;

export const resolveUiServe = (verifyUi: EnabledVerifyUiConfig, repoDir: string): UiServeResolution => {
  const serve: Partial<NonNullable<WfReviewUiConfig['serve']>> = typeof verifyUi === 'object' ? verifyUi.serve ?? {} : {};
  const port = serve.port ?? (serve.url ? resolveUrlPort(serve.url) : UI_SERVE_DEFAULT_PORT);
  if (serve.command && BARE_PORT_PLACEHOLDER.test(serve.command)) return { ok: false, reason: BARE_PORT_MESSAGE };
  const choice = getPackageManagerChoice(repoDir);
  if (choice?.status === 'unavailable') return { ok: false, reason: choice.reason };
  const pm = detectPackageManager(repoDir);
  const cwd = serve.command ? repoDir : resolveServeDir(repoDir);
  if (!serve.command && !hasDevScript(cwd)) return { ok: false, reason: MISSING_DEV_SCRIPT_MESSAGE };
  const command = serve.command
    ? serve.command.replaceAll('${pm}', pm).replaceAll('${port}', String(port))
    : buildDefaultCommand(pm, port);
  return { ok: true, value: { command, cwd, port, url: serve.url ?? `http://localhost:${port}`, env: { PORT: String(port) } } };
};
