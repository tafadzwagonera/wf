import * as fs from 'node:fs';
import { CliPresenter } from '../presentation/cli-presenter.service';
import type { PromptService } from '../presentation/prompt.service';
import { getWfHomeDir, getWfLogDir, getWfStateDir } from './wf-paths';
import { FileSystemError } from '../errors/app.error';

const throwWfHomeMissing = (wfHome: string, verb: 'does not exist' | 'is required'): never => {
  throw new FileSystemError(`The wf home directory (${wfHome}) ${verb}. Create it manually:\n\n  mkdir -p ${wfHome}/logs ${wfHome}/state`);
};

const requireInteractiveConfirmation = async (wfHome: string, promptService: PromptService): Promise<void> => {
  if (!process.stdin.isTTY) throwWfHomeMissing(wfHome, 'does not exist');

  new CliPresenter().note('warning', `The wf home directory (${wfHome}) does not exist.`, {
    indent: 0,
    stream: 'stderr',
    logToFile: false,
  });
  const confirm = await promptService.confirm({ message: 'Create it now?', default: true });

  if (!confirm) throwWfHomeMissing(wfHome, 'is required');
};

export const ensureWfHome = async (promptService: PromptService): Promise<void> => {
  const wfHome = getWfHomeDir();
  if (fs.existsSync(wfHome)) return;

  await requireInteractiveConfirmation(wfHome, promptService);

  for (const dir of [wfHome, getWfLogDir(), getWfStateDir()]) {
    fs.mkdirSync(dir, { recursive: true });
  }
};
