import { Test } from '@nestjs/testing';
import { CommitterAgent } from './committer.agent';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { GitService } from '../integrations/git/git.service';
import { CommitStageService } from '../workflows/stages/commit-stage.service';
import { reviewCommitMessage } from '../common/utils/commit-message-prompt';
import { PromptService } from '../common/presentation/prompt.service';
import { createMockPromptService } from '../common/testing/prompt-service';

const mockPromptService = createMockPromptService();

jest.mock('../common/utils/commit-message-prompt');

describe('CommitterAgent', () => {
  beforeEach(() => {
    (reviewCommitMessage as jest.MockedFunction<typeof reviewCommitMessage>)
      .mockImplementation(async ({ message }) => message);
  });

  afterEach(() => jest.restoreAllMocks());

  it('delegates commit message generation to CommitStageService', async () => {
    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        CommitterAgent,
        {
          provide: CliPresenter,
          useValue: {
            stageHeader: jest.fn(),
            separator: jest.fn(),
            progress: jest.fn(),
            outcome: jest.fn(),
            detail: jest.fn(),
            summaryBlock: jest.fn(),
          },
        },
        {
          provide: GitService,
          useValue: {
            getStatus: jest.fn().mockResolvedValue({ files: ['src/auth.ts'], staged: [] }),
            stageAll: jest.fn().mockResolvedValue(undefined),
            getDiff: jest.fn().mockResolvedValue('diff --git a/file b/file'),
            getRecentCommits: jest.fn().mockResolvedValue([{ message: 'PROJ-100: prior change' }]),
            commit: jest.fn().mockResolvedValue('abc123'),
          },
        },
        {
          provide: CommitStageService,
          useValue: {
            generateCommitMessage: jest.fn().mockResolvedValue('PROJ-123: restore login redirect'),
          },
        },
      ],
    }).compile();

    const agent = module.get(CommitterAgent);
    const commitStageService = module.get(CommitStageService);
    const gitService = module.get(GitService);

    await agent.execute({ repoDir: '/tmp/repo', ticketContext: 'Fix login callback', ticketKey: 'PROJ-123' });

    expect(commitStageService.generateCommitMessage).toHaveBeenCalledWith({
      diff: 'diff --git a/file b/file',
      ticketKey: 'PROJ-123',
      commitHistory: ['PROJ-100: prior change'],
      ticketContext: 'Fix login callback',
    });
    expect(gitService.stageAll).toHaveBeenCalled();
  });

  it('warns and skips message generation and commit when the working tree is clean', async () => {
    const presenter = { stageHeader: jest.fn(), separator: jest.fn(), progress: jest.fn(), outcome: jest.fn() };
    const gitService = {
      getStatus: jest.fn().mockResolvedValue({ files: [], staged: [] }),
      stageAll: jest.fn(), getDiff: jest.fn(), getRecentCommits: jest.fn(), commit: jest.fn(),
    };
    const commitStageService = { generateCommitMessage: jest.fn() };
    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        CommitterAgent,
        { provide: CliPresenter, useValue: presenter },
        { provide: GitService, useValue: gitService },
        { provide: CommitStageService, useValue: commitStageService },
      ],
    }).compile();

    await module.get(CommitterAgent).execute({ repoDir: '/tmp/repo', ticketKey: 'PROJ-123' });

    expect(presenter.outcome).toHaveBeenCalledWith('warning', 'No changes to commit');
    expect(commitStageService.generateCommitMessage).not.toHaveBeenCalled();
    expect(gitService.commit).not.toHaveBeenCalled();
  });

  it('does not widen an already-scoped stage by calling stageAll when files are already staged', async () => {
    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        CommitterAgent,
        {
          provide: CliPresenter,
          useValue: {
            stageHeader: jest.fn(),
            separator: jest.fn(),
            progress: jest.fn(),
            outcome: jest.fn(),
            detail: jest.fn(),
            summaryBlock: jest.fn(),
          },
        },
        {
          provide: GitService,
          useValue: {
            getStatus: jest.fn().mockResolvedValue({ files: ['src/auth.ts'], staged: ['src/auth.ts'] }),
            stageAll: jest.fn().mockResolvedValue(undefined),
            getDiff: jest.fn().mockResolvedValue('diff --git a/file b/file'),
            getRecentCommits: jest.fn().mockResolvedValue([]),
            commit: jest.fn().mockResolvedValue('abc123'),
          },
        },
        {
          provide: CommitStageService,
          useValue: {
            generateCommitMessage: jest.fn().mockResolvedValue('PROJ-123: restore login redirect'),
          },
        },
      ],
    }).compile();

    const agent = module.get(CommitterAgent);
    const gitService = module.get(GitService);

    await agent.execute({ repoDir: '/tmp/repo', ticketKey: 'PROJ-123' });

    expect(gitService.stageAll).not.toHaveBeenCalled();
  });

  describe('commit message review', () => {
    const reviewMock = reviewCommitMessage as jest.MockedFunction<typeof reviewCommitMessage>;
    const originalStdinTty = process.stdin.isTTY;
    const originalStdoutTty = process.stdout.isTTY;

    const createAgent = async () => {
      const commitStageService = {
        generateCommitMessage: jest.fn().mockResolvedValue('PROJ-4220: generated subject'),
      };
      const gitService = {
        getStatus: jest.fn().mockResolvedValue({ files: ['src/auth.ts'], staged: ['src/auth.ts'] }),
        stageAll: jest.fn().mockResolvedValue(undefined),
        getDiff: jest.fn().mockResolvedValue('diff --git a/file b/file'),
        getRecentCommits: jest.fn().mockResolvedValue([]),
        commit: jest.fn().mockResolvedValue('abc123'),
      };
      const module = await Test.createTestingModule({
        providers: [
          { provide: PromptService, useValue: mockPromptService },
          CommitterAgent,
          {
            provide: CliPresenter,
            useValue: {
              stageHeader: jest.fn(),
              separator: jest.fn(),
              progress: jest.fn(),
              outcome: jest.fn(),
              detail: jest.fn(),
              summaryBlock: jest.fn(),
            },
          },
          { provide: GitService, useValue: gitService },
          { provide: CommitStageService, useValue: commitStageService },
        ],
      }).compile();
      return { agent: module.get(CommitterAgent), gitService, commitStageService };
    };

    const setTty = (isTty: boolean): void => {
      Object.defineProperty(process.stdin, 'isTTY', { value: isTty, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: isTty, configurable: true });
    };

    beforeEach(() => {
      reviewMock.mockReset();
    });

    afterEach(() => {
      Object.defineProperty(process.stdin, 'isTTY', { value: originalStdinTty, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: originalStdoutTty, configurable: true });
    });

    it('commits with the message the user edited in the review prompt', async () => {
      setTty(true);
      reviewMock.mockResolvedValue('PROJ-4220: edited subject\n\nedited body');
      const { agent, gitService } = await createAgent();

      await agent.execute({ repoDir: '/tmp/repo', ticketKey: 'PROJ-4220' });

      expect(reviewMock).toHaveBeenCalledWith({
        message: 'PROJ-4220: generated subject', interactive: true, promptService: mockPromptService,
      });
      expect(gitService.commit).toHaveBeenCalledWith({
        message: 'PROJ-4220: edited subject\n\nedited body', cwd: '/tmp/repo',
      });
    });

    it('generates the message without a ticket key under the requested commit format', async () => {
      setTty(false);
      reviewMock.mockImplementation(async ({ message }) => message);
      const { agent, commitStageService } = await createAgent();

      await agent.execute({
        commitFormat: 'conventional', repoDir: '/tmp/repo', silent: true, suppressHeader: false,
        ticketContext: 'Fix country code',
      });

      expect(commitStageService.generateCommitMessage).toHaveBeenCalledTimes(1);
      expect(commitStageService.generateCommitMessage).toHaveBeenCalledWith({
        diff: 'diff --git a/file b/file',
        ticketKey: undefined,
        commitHistory: [],
        ticketContext: 'Fix country code',
        format: 'conventional',
      });
    });

    it('marks the review non-interactive when the session has no TTY', async () => {
      setTty(false);
      reviewMock.mockImplementation(async ({ message }) => message);
      const { agent, gitService } = await createAgent();

      await agent.execute({ repoDir: '/tmp/repo', ticketKey: 'PROJ-4220' });

      expect(reviewMock).toHaveBeenCalledWith({
        message: 'PROJ-4220: generated subject', interactive: false, promptService: mockPromptService,
      });
      expect(gitService.commit).toHaveBeenCalledWith({ message: 'PROJ-4220: generated subject', cwd: '/tmp/repo' });
    });

    it('marks the review non-interactive in silent mode even on a TTY', async () => {
      setTty(true);
      reviewMock.mockImplementation(async ({ message }) => message);
      const { agent } = await createAgent();

      await agent.execute({ repoDir: '/tmp/repo', silent: true, suppressHeader: false, ticketKey: 'PROJ-4220' });

      expect(reviewMock).toHaveBeenCalledWith({
        message: 'PROJ-4220: generated subject', interactive: false, promptService: mockPromptService,
      });
    });
  });
});
