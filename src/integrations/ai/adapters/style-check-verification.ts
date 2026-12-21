import { appendToLogFile } from '../../../common/logger/log-file-writer';
import { runStyleCheck } from '../../../common/style-check/style-check-runner';
import type { CliPresenter } from '../../../common/presentation/cli-presenter.service';
import type { VerificationOutcome } from '../../../common/types/agent.schema';
import type { WfStyleCheckConfig } from '../../../common/types/config.schema';
import { getEnforcedFailures } from './verification-report';

export interface StyleCheckAfterPolicyParams {
  outcomes: VerificationOutcome[];
  repoDir: string;
  config: WfStyleCheckConfig | undefined;
  presenter: CliPresenter;
}

export const appendStyleCheckAfterPolicy = async (
  params: StyleCheckAfterPolicyParams,
): Promise<VerificationOutcome[]> => {
  const { outcomes, repoDir, config, presenter } = params;
  if (config?.enabled !== true) return outcomes;
  if (getEnforcedFailures(outcomes).length > 0) {
    appendToLogFile('INFO', 'style-check.skipped reason=policy-failed', 'style-check');
    presenter.progress('  Style check skipped: a verification step failed or was interrupted (it runs once every step passes)');
    return outcomes;
  }
  return [...outcomes, await runStyleCheck({ repoDir, config, presenter })];
};
