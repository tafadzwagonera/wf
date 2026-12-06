import { createRequire } from 'node:module';
import type { ConfirmAnchor } from './anchor-repo';
import { lazyModuleKey, requireLazyModule } from './lazy-module';

const moduleRequire = createRequire(__filename);

/**
 * Prompt the user with a yes/no question, loading the prompt service only when a prompt is needed.
 *
 * @param message - Question shown to the user
 * @returns True when the user answers yes
 */
export const confirmAnchor: ConfirmAnchor = async message => {
  const { PromptService, questionMarkPrefix }: typeof import('../common/presentation/prompt.service') = requireLazyModule(
    lazyModuleKey.promptService, () => moduleRequire('../common/presentation/prompt.service'),
  );
  return new PromptService().confirm({ message, default: true, prefix: questionMarkPrefix });
};
