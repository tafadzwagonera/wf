import type { PromptService } from '../common/presentation/prompt.service';

type CommitMessageReviewOptions = {
  message: string;
  interactive: boolean;
  promptService: PromptService;
};

type CommitMessageAction = 'use' | 'edit';

/**
 * Lets the user accept the generated commit message or edit it, subject and body together,
 * before the commit is created.
 *
 * @param options - The generated message, whether the session can prompt, and the prompt service to ask with
 * @returns The message to commit with: the generated one, or the user's edited version
 */
export const reviewCommitMessage = async (options: CommitMessageReviewOptions): Promise<string> => {
  if (!options.interactive) return options.message;

  const action = await promptForAction(options.promptService);
  if (action === 'use') return options.message;
  return promptForEditedMessage(options.promptService, options.message);
};

const promptForAction = (promptService: PromptService): Promise<CommitMessageAction> => {
  return promptService.select<CommitMessageAction>({
    message: 'Commit message:',
    choices: [
      { name: 'Use this message', value: 'use' },
      { name: 'Edit message (subject and body)', value: 'edit' },
    ],
    default: 'use',
  });
};

const promptForEditedMessage = async (promptService: PromptService, message: string): Promise<string> => {
  const edited = await promptService.editor({
    message: 'Edit the commit message (first line is the subject, then a blank line, then the body):',
    default: message,
    validate: (value: string) => value.trim().length > 0 || 'Commit message cannot be empty',
  });
  return edited.trim();
};
