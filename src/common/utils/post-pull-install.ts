import { CliPresenter } from '../presentation/cli-presenter.service';
import { installDependencies } from './install-dependencies';

export const runPostPullDependencyInstall = async (
  repoDir: string,
  skip?: boolean,
  silent?: boolean,
  presenter: CliPresenter = new CliPresenter()
): Promise<void> => {
  if (skip) return;
  const result = await installDependencies(repoDir);
  if (!result.success) {
    presenter.note('warning', `⚠ ${result.warning}`);
    return;
  }
  if (result.skipped || silent) return;
  presenter.progress(`  ✔ Dependencies updated via ${result.packageManager}`);
};
