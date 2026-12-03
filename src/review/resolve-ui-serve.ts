import * as fs from 'node:fs';
import * as path from 'node:path';
import { UI_SERVE_DEFAULT_PORT } from '../common/constant';
import { resolveUrlPort, type WfReviewUiConfig, type WfReviewVerifyUiConfig } from '../common/types/config.schema';
import {
  detectPackageManager,
  packageManagerScriptArgSeparator,
  type PackageManager,
} from '../common/utils/detect-repo-conventions';

export interface ResolvedUiServe {
  command: string;
  port: number;
  url: string;
  env: { PORT: string };
}

export type EnabledVerifyUiConfig = Exclude<WfReviewVerifyUiConfig, false>;

export type UiServeResolution = { ok: true; value: ResolvedUiServe } | { ok: false; reason: string };

const MISSING_DEV_SCRIPT_MESSAGE = 'add a dev script or set stages.review.verifyUi.serve.command';

const BARE_PORT_PLACEHOLDER = /(?<!\$)\{port\}/;
const BARE_PORT_MESSAGE = 'serve.command contains {port}; use ${port} instead';

const hasDevScript = (repoDir: string): boolean => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>;
    };
    return typeof pkg.scripts?.dev === 'string';
  } catch {
    return false;
  }
};

const buildDefaultCommand = (pm: PackageManager, port: number): string => {
  const runDev = pm === 'npm' ? 'npm run dev' : `${pm} dev`;
  return `${runDev}${packageManagerScriptArgSeparator(pm)}--port ${port}`;
};

export const resolveUiServe = (verifyUi: EnabledVerifyUiConfig, repoDir: string): UiServeResolution => {
  const serve: Partial<NonNullable<WfReviewUiConfig['serve']>> = typeof verifyUi === 'object' ? verifyUi.serve ?? {} : {};
  const port = serve.port ?? (serve.url ? resolveUrlPort(serve.url) : UI_SERVE_DEFAULT_PORT);
  if (serve.command && BARE_PORT_PLACEHOLDER.test(serve.command)) return { ok: false, reason: BARE_PORT_MESSAGE };
  const pm = detectPackageManager(repoDir);
  if (!serve.command && !hasDevScript(repoDir)) return { ok: false, reason: MISSING_DEV_SCRIPT_MESSAGE };
  const command = serve.command
    ? serve.command.replaceAll('${pm}', pm).replaceAll('${port}', String(port))
    : buildDefaultCommand(pm, port);
  return { ok: true, value: { command, port, url: serve.url ?? `http://127.0.0.1:${port}`, env: { PORT: String(port) } } };
};
