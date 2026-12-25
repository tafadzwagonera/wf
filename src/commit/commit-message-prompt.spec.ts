import { reviewCommitMessage } from './commit-message-prompt';
import { asPromptService, createMockPromptService, resetMockPromptService } from '../common/testing/prompt-service';

describe('reviewCommitMessage', () => {
  const mockPromptService = createMockPromptService();
  const generatedMessage = 'PROJ-4220: Validate country code\n\nThe payload now sends a two-letter code.';
  const review = (interactive: boolean): Promise<string> =>
    reviewCommitMessage({ message: generatedMessage, interactive, promptService: asPromptService(mockPromptService) });

  afterEach(() => {
    jest.restoreAllMocks();
    resetMockPromptService(mockPromptService);
  });

  it('returns the message untouched without prompting when the session is not interactive', async () => {
    const result = await review(false);

    expect(result).toBe(generatedMessage);
    expect(mockPromptService.select).not.toHaveBeenCalled();
    expect(mockPromptService.editor).not.toHaveBeenCalled();
  });

  it('returns the generated message when the user chooses to use it', async () => {
    mockPromptService.select.mockResolvedValueOnce('use');

    const result = await review(true);

    expect(result).toBe(generatedMessage);
    expect(mockPromptService.select).toHaveBeenCalledTimes(1);
    const [question] = mockPromptService.select.mock.calls[0];
    expect(question.choices.map(choice => choice.value)).toEqual(['use', 'edit']);
    expect(question.default).toBe('use');
    expect(mockPromptService.editor).not.toHaveBeenCalled();
  });

  it('opens the whole message, subject and body, in the editor when the user chooses to edit', async () => {
    mockPromptService.select.mockResolvedValueOnce('edit');
    mockPromptService.editor.mockResolvedValueOnce('PROJ-4220: Validate country code\n\nReworded body.\n');

    const result = await review(true);

    expect(result).toBe('PROJ-4220: Validate country code\n\nReworded body.');
    expect(mockPromptService.select).toHaveBeenCalledTimes(1);
    expect(mockPromptService.editor).toHaveBeenCalledTimes(1);
    expect(mockPromptService.editor.mock.calls[0][0].default).toBe(generatedMessage);
  });

  it('rejects an empty edited message so the editor opens again', async () => {
    mockPromptService.select.mockResolvedValueOnce('edit');
    mockPromptService.editor.mockResolvedValueOnce('PROJ-4220: Fix');

    await review(true);

    expect(mockPromptService.editor).toHaveBeenCalledTimes(1);
    const { validate } = mockPromptService.editor.mock.calls[0][0];
    expect(validate?.('   \n')).toBe('Commit message cannot be empty');
    expect(validate?.('PROJ-4220: Fix')).toBe(true);
  });
});
