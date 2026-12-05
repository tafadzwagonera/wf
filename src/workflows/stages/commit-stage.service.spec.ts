import { Test } from '@nestjs/testing';
import { AiService } from '../../integrations/ai/ai.service';
import { CommitStageService } from './commit-stage.service';
import { AiProviderError } from '../../common/utils/errors';

describe('CommitStageService', () => {
  const buildService = async () => {
    const module = await Test.createTestingModule({
      providers: [
        CommitStageService,
        {
          provide: AiService,
          useValue: {
            execute: jest.fn().mockResolvedValue({
              content: 'fix(auth): restore login redirect',
            }),
            generateCommitText: jest.fn().mockResolvedValue('fix(auth): restore login redirect'),
            generateCommitMessage: jest.fn().mockResolvedValue('fix: restore login redirect'),
          },
        },
      ],
    }).compile();

    return {
      service: module.get(CommitStageService),
      aiService: module.get(AiService),
    };
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('generates a conventional commit message from the standalone command prompt path', async () => {
    const { service, aiService } = await buildService();

    const message = await service.generateCommitMessage({
      diff: 'diff --git a/file b/file',
      ticketKey: 'PROJ-123',
      conventional: true,
    });

    const generateCommitText = aiService.generateCommitText as jest.Mock;
    expect(generateCommitText).toHaveBeenCalledTimes(1);
    expect(generateCommitText.mock.calls[0][0]).toEqual(expect.objectContaining({
      prompt: expect.stringContaining('Use conventional commits format'),
      temperature: 0.7,
    }));
    expect(message).toBe('PROJ-123: fix(auth): restore login redirect');
  });

  it('instructs the model to use "feat" only for new behavior, not behavior-preserving fixes', async () => {
    const { service, aiService } = await buildService();
    const execute = aiService.generateCommitText as jest.Mock;

    await service.generateCommitMessage({
      diff: 'diff --git a/file b/file',
      ticketKey: 'PROJ-123',
      conventional: true,
    });

    const prompt = execute.mock.calls[0][0].prompt as string;
    expect(prompt).toContain('Use "feat" only when the change introduces new behavior');
  });

  it('surfaces scopes used in recent standalone commit history', async () => {
    const { service, aiService } = await buildService();
    const execute = aiService.generateCommitText as jest.Mock;

    await service.generateCommitMessage({
      diff: 'diff --git a/file b/file',
      ticketKey: 'PROJ-123',
      conventional: true,
      recentCommitMessages: ['feat(ai): add stage routing', 'fix(cli): correct help output'],
    });

    const prompt = execute.mock.calls[0][0].prompt as string;
    expect(prompt).toContain("Scopes already used in this repo's history: ai, cli");
  });

  it('omits the known-scopes line when no recent commit history is supplied', async () => {
    const { service, aiService } = await buildService();
    const execute = aiService.generateCommitText as jest.Mock;

    await service.generateCommitMessage({
      diff: 'diff --git a/file b/file',
      ticketKey: 'PROJ-123',
      conventional: true,
    });

    const prompt = execute.mock.calls[0][0].prompt as string;
    expect(prompt).not.toContain('Scopes already used');
  });

  it('omits conventional-format examples and instructions when --conventional is not requested', async () => {
    const { service, aiService } = await buildService();
    const execute = aiService.generateCommitText as jest.Mock;
    execute.mockResolvedValueOnce('JWT token validation');

    await service.generateCommitMessage({ diff: 'diff --git a/file b/file', ticketKey: 'PROJ-123' });

    const prompt = execute.mock.calls[0][0].prompt as string;
    expect(prompt).not.toContain('Use conventional commits format');
    expect(prompt).not.toContain('feat(auth):');
    expect(prompt).toContain('"JWT token validation"');
  });

  it('normalizes agent-generated commit messages to a single ticket prefix', async () => {
    const { service, aiService } = await buildService();

    const message = await service.generateCommitMessage({
      diff: 'diff --git a/file b/file',
      ticketKey: 'PROJ-123',
      commitHistory: ['PROJ-100: previous change'],
      ticketContext: 'Fix login callback handling',
    });

    expect(aiService.generateCommitMessage).toHaveBeenCalledWith(
      'diff --git a/file b/file',
      ['PROJ-100: previous change'],
      'auto',
      'Fix login callback handling'
    );
    expect(message).toBe('PROJ-123: restore login redirect');
  });

  it('retries the standalone prompt when the type implies docs-only but source files changed', async () => {
    const { service, aiService } = await buildService();
    const execute = aiService.generateCommitText as jest.Mock;
    execute
      .mockResolvedValueOnce('docs(review): document the thing')
      .mockResolvedValueOnce('fix(review): isolate verification in a worktree');

    const diff = 'diff --git a/src/app.ts b/src/app.ts\n+++ b/src/app.ts\n+const x = 1;\n'
      + 'diff --git a/README.md b/README.md\n+++ b/README.md\n+docs line\n';

    const message = await service.generateCommitMessage({ diff, ticketKey: 'PROJ-123', conventional: true });

    expect(execute).toHaveBeenCalledTimes(2);
    const secondPrompt = execute.mock.calls[1][0].prompt as string;
    expect(secondPrompt).toContain('Correction:');
    expect(message).toBe('PROJ-123: fix(review): isolate verification in a worktree');
  });

  it('does not retry the standalone prompt when the changeset really is docs-only', async () => {
    const { service, aiService } = await buildService();
    const execute = aiService.generateCommitText as jest.Mock;
    execute.mockResolvedValueOnce('docs(review): document the thing');

    const diff = 'diff --git a/README.md b/README.md\n+++ b/README.md\n+docs line\n';

    await service.generateCommitMessage({ diff, ticketKey: 'PROJ-123', conventional: true });

    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('raises an AiProviderError instead of normalizing a blank standalone commit response', async () => {
    const { service, aiService } = await buildService();
    const generateCommitText = aiService.generateCommitText as jest.Mock;
    generateCommitText
      .mockResolvedValueOnce('docs(review): document the thing')
      .mockRejectedValueOnce(new AiProviderError('Commit response was truncated', undefined, true, 'truncation'));

    const diff = 'diff --git a/src/app.ts b/src/app.ts\n+++ b/src/app.ts\n+const x = 1;\n'
      + 'diff --git a/README.md b/README.md\n+++ b/README.md\n+docs line\n';

    await expect(
      service.generateCommitMessage({
        diff,
        ticketKey: 'PROJ-123',
        conventional: true,
      })
    ).rejects.toMatchObject({ category: 'truncation' } satisfies Partial<AiProviderError>);
    expect(generateCommitText).toHaveBeenCalledTimes(2);
    expect(generateCommitText.mock.calls[0][0]).toEqual(expect.objectContaining({
      prompt: expect.not.stringContaining('Correction:'),
      temperature: 0.7,
    }));
    expect(generateCommitText.mock.calls[1][0]).toEqual(expect.objectContaining({
      prompt: expect.stringContaining('Correction:'),
      temperature: 0.7,
    }));
  });

  describe('requested commit format without a ticket key', () => {
    it.each(['conventional', 'freeform', 'auto'] as const)(
      'asks the provider for the %s format and keeps the message unprefixed',
      async format => {
        const { service, aiService } = await buildService();
        (aiService.generateCommitMessage as jest.Mock).mockResolvedValue('fix(checkout): Validate country code');

        const message = await service.generateCommitMessage({
          diff: 'diff --git a/file b/file',
          commitHistory: ['init'],
          ticketContext: 'Fix country code',
          format,
        });

        expect(aiService.generateCommitMessage).toHaveBeenCalledTimes(1);
        expect(aiService.generateCommitMessage).toHaveBeenCalledWith(
          'diff --git a/file b/file', ['init'], format, 'Fix country code'
        );
        expect(message).toBe('fix(checkout): Validate country code');
      }
    );

    it('still strips a conventional prefix and adds the ticket key when no format is requested', async () => {
      const { service, aiService } = await buildService();
      (aiService.generateCommitMessage as jest.Mock).mockResolvedValue('fix(checkout): Validate country code');

      const message = await service.generateCommitMessage({
        diff: 'diff --git a/file b/file',
        ticketKey: 'PROJ-4220',
        commitHistory: [],
      });

      expect(aiService.generateCommitMessage).toHaveBeenCalledWith('diff --git a/file b/file', [], 'auto', undefined);
      expect(message).toBe('PROJ-4220: Validate country code');
    });
  });
});
