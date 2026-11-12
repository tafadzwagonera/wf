import inquirer from 'inquirer';

type CommitMessageReviewOptions = {
  message: string;
  interactive: boolean;
};

type CommitMessageAction = 'use' | 'edit';

/**
 * Lets the user accept the generated commit message or edit it, subject and body together,
 * before the commit is created.
 *
 * @param options - The generated message and whether the session can prompt
 * @returns The message to commit with: the generated one, or the user's edited version
 */
export const reviewCommitMessage = async (options: CommitMessageReviewOptions): Promise<string> => {
  if (!options.interactive) return options.message;

  const action = await promptForAction();
  if (action === 'use') return options.message;
  return promptForEditedMessage(options.message);
};

const promptForAction = async (): Promise<CommitMessageAction> => {
  const { action } = await inquirer.prompt<{ action: CommitMessageAction }>([{
    type: 'list',
    name: 'action',
    message: 'Commit message:',
    prefix: ' ',
    choices: [
      { name: 'Use this message', value: 'use' },
      { name: 'Edit message (subject and body)', value: 'edit' },
    ],
    default: 'use',
  }]);
  return action;
};

const promptForEditedMessage = async (message: string): Promise<string> => {
  const { edited } = await inquirer.prompt<{ edited: string }>([{
    type: 'editor',
    name: 'edited',
    message: 'Edit the commit message (first line is the subject, then a blank line, then the body):',
    prefix: ' ',
    default: message,
    validate: (value: string) => value.trim().length > 0 || 'Commit message cannot be empty',
  }]);
  return edited.trim();
};
