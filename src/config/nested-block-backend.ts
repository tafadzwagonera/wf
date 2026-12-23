import type { WfAiProviderConfig, WfAiProviderName, WfBackendMode } from '../common/types/config.schema';
import { resolveDefaultStageBackend } from './stage-backend-defaults';
import type { StageBackendDefaultStageName } from './stage-backend-defaults';

export interface NestedBlockBackendInput {
  stageName: StageBackendDefaultStageName;
  block: { provider?: WfAiProviderName; backend?: WfBackendMode } | undefined;
  stage: { provider?: WfAiProviderName; backend?: WfBackendMode };
  providers: readonly Pick<WfAiProviderConfig, 'provider' | 'backend'>[];
}

export const isAgentProvider = (provider: WfAiProviderName | undefined): provider is 'anthropic' | 'openai' =>
  provider === 'anthropic' || provider === 'openai';

export const isStageBackend = (backend: WfBackendMode | undefined): boolean => backend === 'agent' || backend === 'cli';

/**
 * Resolves the backend of a nested stage block (`planStepVerification`, `designConformance`,
 * `review.approval`). Order: the block's own backend; the stage backend when the block uses the stage
 * provider (the loader has already applied the stage default to it); otherwise the block provider's
 * `ai[]` backend; otherwise the stage default. The stage backend is skipped for another provider because
 * it belongs to the stage provider.
 * @param input - Stage name, nested block, stage target and configured `ai[]` providers
 * @returns The backend the nested block runs on, or undefined when the stage backend is unset
 */
export const resolveNestedBlockBackend = (input: NestedBlockBackendInput): WfBackendMode | undefined => {
  const { stageName, block, stage, providers } = input;
  if (block?.backend) return block.backend;
  if (!block?.provider || block.provider === stage.provider) return stage.backend;
  const entryBackend = providers.find(entry => entry.provider === block.provider)?.backend;
  if (entryBackend) return entryBackend;
  return isAgentProvider(block.provider) ? resolveDefaultStageBackend(stageName) : 'standard';
};
