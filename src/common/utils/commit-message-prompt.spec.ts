import inquirer from 'inquirer';
import { reviewCommitMessage } from './commit-message-prompt';

jest.mock('inquirer');

describe('reviewCommitMessage', () => {
  const promptMock = inquirer.prompt as jest.MockedFunction<typeof inquirer.prompt>;
  const generatedMessage = 'PROJ-4220: Validate country code\n\nThe payload now sends a two-letter code.';

  const questionAt = (callIndex: number): any => (promptMock.mock.calls[callIndex] as any[])[0][0];

  beforeEach(() => {
    promptMock.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns the message untouched without prompting when the session is not interactive', async () => {
    const result = await reviewCommitMessage({ message: generatedMessage, interactive: false });

    expect(result).toBe(generatedMessage);
    expect(promptMock).not.toHaveBeenCalled();
  });

  it('returns the generated message when the user chooses to use it', async () => {
    promptMock.mockResolvedValueOnce({ action: 'use' } as any);

    const result = await reviewCommitMessage({ message: generatedMessage, interactive: true });

    expect(result).toBe(generatedMessage);
    expect(promptMock).toHaveBeenCalledTimes(1);
    expect(questionAt(0).choices.map((choice: any) => choice.value)).toEqual(['use', 'edit']);
    expect(questionAt(0).default).toBe('use');
  });

  it('opens the whole message, subject and body, in the editor when the user chooses to edit', async () => {
    promptMock
      .mockResolvedValueOnce({ action: 'edit' } as any)
      .mockResolvedValueOnce({ edited: 'PROJ-4220: Validate country code\n\nReworded body.\n' } as any);

    const result = await reviewCommitMessage({ message: generatedMessage, interactive: true });

    expect(result).toBe('PROJ-4220: Validate country code\n\nReworded body.');
    expect(promptMock).toHaveBeenCalledTimes(2);
    expect(questionAt(1).type).toBe('editor');
    expect(questionAt(1).default).toBe(generatedMessage);
  });

  it('rejects an empty edited message so the editor opens again', async () => {
    promptMock
      .mockResolvedValueOnce({ action: 'edit' } as any)
      .mockResolvedValueOnce({ edited: 'PROJ-4220: Fix' } as any);

    await reviewCommitMessage({ message: generatedMessage, interactive: true });

    expect(promptMock).toHaveBeenCalledTimes(2);
    expect(questionAt(1).validate('   \n')).toBe('Commit message cannot be empty');
    expect(questionAt(1).validate('PROJ-4220: Fix')).toBe(true);
  });
});
