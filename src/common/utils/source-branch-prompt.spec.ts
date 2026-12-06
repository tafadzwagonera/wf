import { isRemoteBranch, promptForSourceBranch } from './source-branch-prompt';
import { asPromptService, createMockPromptService } from '../testing/prompt-service';

describe('promptForSourceBranch', () => {
  const mockPromptService = createMockPromptService();
  const promptService = asPromptService(mockPromptService);

  beforeEach(() => {
    mockPromptService.select.mockResolvedValue('develop');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    mockPromptService.select.mockReset();
  });

  it('offers dev branches and the main branch as choices', async () => {
    const result = await promptForSourceBranch(promptService, ['develop', 'dev'], 'main');

    expect(result).toBe('develop');
    expect(mockPromptService.select).toHaveBeenCalledTimes(1);
    const [question] = mockPromptService.select.mock.calls[0];
    expect(question.choices.map(c => c.value)).toEqual(['develop', 'dev', 'main']);
  });

  it('omits the main branch choice when none is detected', async () => {
    await promptForSourceBranch(promptService, ['develop']);

    expect(mockPromptService.select).toHaveBeenCalledTimes(1);
    const [question] = mockPromptService.select.mock.calls[0];
    expect(question.choices.map(c => c.value)).toEqual(['develop']);
  });

  it('defaults the prompt selection to the first dev branch', async () => {
    await promptForSourceBranch(promptService, ['develop', 'dev']);

    expect(mockPromptService.select).toHaveBeenCalledTimes(1);
    expect(mockPromptService.select.mock.calls[0][0].default).toBe('develop');
  });
});

describe('isRemoteBranch', () => {
  it('treats origin/-prefixed branches as remote', () => {
    expect(isRemoteBranch('origin/develop')).toBe(true);
  });

  it('treats remotes/-prefixed branches as remote', () => {
    expect(isRemoteBranch('remotes/origin/develop')).toBe(true);
  });

  it('treats a plain local branch name as not remote', () => {
    expect(isRemoteBranch('develop')).toBe(false);
  });
});
