import { selectProviderSession } from './provider-session-prompt';
import { asPromptService, createMockPromptService, resetMockPromptService } from '../testing/prompt-service';

const mockFingerprint = { provider: 'anthropic' as const, backend: 'cli' as const };
const mockCandidate = {
  stage: 'plan',
  provider: 'anthropic' as const,
  backend: 'agent' as const,
  providerSessionId: 'session-123',
  recordedAt: '2026-09-28T10:00:00.000Z',
};

describe('selectProviderSession', () => {
  const mockPromptService = createMockPromptService();
  const promptService = asPromptService(mockPromptService);

  afterEach(() => {
    jest.restoreAllMocks();
    resetMockPromptService(mockPromptService);
  });

  it('returns the latest candidate and displays its stage and session ID', async () => {
    mockPromptService.select.mockResolvedValue('latest');

    const selection = await selectProviderSession({
      candidate: mockCandidate,
      fingerprint: mockFingerprint,
      interactive: true,
      promptService,
    });

    expect(selection).toEqual({ kind: 'latest', stage: 'plan', providerSessionId: 'session-123' });
    expect(mockPromptService.select).toHaveBeenCalledTimes(1);
    const [question] = mockPromptService.select.mock.calls[0];
    expect(question.choices).toEqual([
      { name: 'Resume latest recorded session — plan: session-123', value: 'latest' },
      { name: 'Use an existing anthropic/cli session', value: 'provided' },
      { name: 'Start a new session', value: 'new' },
    ]);
    expect(question.default).toBe('latest');
  });

  it('trims a user-provided provider session ID', async () => {
    mockPromptService.select.mockResolvedValueOnce('provided');
    mockPromptService.input.mockResolvedValueOnce('  supplied-session  ');

    await expect(selectProviderSession({
      candidate: mockCandidate,
      fingerprint: mockFingerprint,
      interactive: true,
      promptService,
    })).resolves.toEqual({ kind: 'provided', providerSessionId: 'supplied-session' });
    expect(mockPromptService.input).toHaveBeenCalledTimes(1);
    expect(mockPromptService.input.mock.calls[0][0].message).toBe('Enter anthropic/cli session ID:');
  });

  it('rejects blank provided session IDs without validating a provider-specific format', async () => {
    mockPromptService.select.mockResolvedValueOnce('provided');
    mockPromptService.input.mockResolvedValueOnce('');

    await selectProviderSession({
      candidate: mockCandidate, fingerprint: mockFingerprint, interactive: true, promptService,
    });

    expect(mockPromptService.input).toHaveBeenCalledTimes(1);
    const { validate } = mockPromptService.input.mock.calls[0][0];
    expect(validate?.('   ')).toBe('Provider session ID is required');
    expect(validate?.('provider session id / any-format')).toBe(true);
  });

  it('returns a new-session selection when chosen', async () => {
    mockPromptService.select.mockResolvedValue('new');

    await expect(selectProviderSession({
      candidate: null,
      fingerprint: mockFingerprint,
      interactive: true,
      promptService,
    })).resolves.toEqual({ kind: 'new' });
    expect(mockPromptService.select).toHaveBeenCalledTimes(1);
    expect(mockPromptService.select.mock.calls[0][0].default).toBe('new');
  });

  it('returns the latest candidate without prompting when non-interactive', async () => {
    await expect(selectProviderSession({
      candidate: mockCandidate,
      fingerprint: mockFingerprint,
      interactive: false,
      promptService,
    })).resolves.toEqual({ kind: 'latest', stage: 'plan', providerSessionId: 'session-123' });

    expect(mockPromptService.select).not.toHaveBeenCalled();
    expect(mockPromptService.input).not.toHaveBeenCalled();
  });

  it('returns a new-session selection without prompting when no candidate exists', async () => {
    await expect(selectProviderSession({
      candidate: null,
      fingerprint: mockFingerprint,
      interactive: false,
      promptService,
    })).resolves.toEqual({ kind: 'new' });

    expect(mockPromptService.select).not.toHaveBeenCalled();
    expect(mockPromptService.input).not.toHaveBeenCalled();
  });

  describe('forcedChoice', () => {
    it('returns a new session without prompting when forced to new', async () => {
      await expect(selectProviderSession({
        candidate: mockCandidate,
        fingerprint: mockFingerprint,
        interactive: true,
        promptService,
        forcedChoice: 'new',
      })).resolves.toEqual({ kind: 'new' });

      expect(mockPromptService.select).not.toHaveBeenCalled();
    });

    it('returns the latest candidate without prompting when forced to latest', async () => {
      await expect(selectProviderSession({
        candidate: mockCandidate,
        fingerprint: mockFingerprint,
        interactive: true,
        promptService,
        forcedChoice: 'latest',
      })).resolves.toEqual({ kind: 'latest', stage: 'plan', providerSessionId: 'session-123' });

      expect(mockPromptService.select).not.toHaveBeenCalled();
    });

    it('returns a new session when forced to latest and no candidate exists', async () => {
      await expect(selectProviderSession({
        candidate: null,
        fingerprint: mockFingerprint,
        interactive: true,
        promptService,
        forcedChoice: 'latest',
      })).resolves.toEqual({ kind: 'new' });

      expect(mockPromptService.select).not.toHaveBeenCalled();
    });

    it('prompts in interactive mode without forcedChoice', async () => {
      mockPromptService.select.mockResolvedValue('new');

      await selectProviderSession({
        candidate: mockCandidate,
        fingerprint: mockFingerprint,
        interactive: true,
        promptService,
      });

      expect(mockPromptService.select).toHaveBeenCalledTimes(1);
      expect(mockPromptService.select.mock.calls[0][0].message).toBe('Select provider session:');
    });
  });
});
