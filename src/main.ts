#!/usr/bin/env node
import { createRequire } from 'node:module';
import { CommandFactory } from 'nest-commander';
import { resolveAnchorArgv } from './bootstrap/anchor-repo';
import { confirmAnchor } from './bootstrap/confirm-anchor';
import { resolveConfigCwd } from './bootstrap/resolve-config-cwd';
import { isHelpInvocation } from './bootstrap/is-help-invocation';
import { getHelpText } from './bootstrap/help-output';
import { lazyModuleKey, requireLazyModule } from './bootstrap/lazy-module';
import { registerTerminationHandlers } from './bootstrap/termination-handlers';

const moduleRequire = createRequire(__filename);

function registerSigintHandler(): void {
  let received = false;
  process.on('SIGINT', () => {
    if (received) process.exit(130);
    received = true;
  });
}

const applyAnchorArgv = async (argv: string[]): Promise<string[]> => {
  const anchorArgv = await resolveAnchorArgv({
    argv,
    cwd: process.cwd(),
    isInteractive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    confirm: confirmAnchor,
  });
  process.argv = [...process.argv.slice(0, 2), ...anchorArgv];
  return anchorArgv;
};

/**
 * Start the CLI, loading config only for non-help invocations.
 *
 * @returns Resolves when the CLI command exits
 */
export async function bootstrap(): Promise<void> {
  const argv = process.argv.slice(2);

  if (isHelpInvocation(argv)) {
    console.log(getHelpText(argv));
    return;
  }

  registerTerminationHandlers();
  const { initializeWfConfig } = requireLazyModule(lazyModuleKey.wfConfigLoader, () => moduleRequire('./config/wf-config-loader'));
  const anchorArgv = await applyAnchorArgv(argv);
  await initializeWfConfig(resolveConfigCwd(anchorArgv));

  const { AppModule } = requireLazyModule(lazyModuleKey.appModule, () => moduleRequire('./app.module'));
  registerSigintHandler();
  await CommandFactory.run(AppModule, ['warn', 'error']);
  process.exit(0);
}

/**
 * Exit the CLI with a non-zero status when bootstrap fails before command handlers run.
 *
 * @param error - The startup error that rejected bootstrap
 * @returns Never returns because the process exits
 */
const handleBootstrapError = (error: unknown): never => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
};

void bootstrap().catch(handleBootstrapError);
