import { Test } from '@nestjs/testing';
import { FetcherAgent } from './fetcher.agent';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { FetchStageService } from '../workflows/stages/fetch-stage.service';

describe('FetcherAgent', () => {
  let agent: FetcherAgent;
  let fetchStageService: { fetchArtifact: jest.Mock; loadArtifact: jest.Mock };
  let presenter: {
    stageHeader: jest.Mock;
    separator: jest.Mock;
    progress: jest.Mock;
    outcome: jest.Mock;
    detail: jest.Mock;
    summaryBlock: jest.Mock;
  };
  let mockConsoleLog: jest.SpyInstance;

  beforeEach(async () => {
    fetchStageService = {
      fetchArtifact: jest.fn(),
      loadArtifact: jest.fn(),
    };
    presenter = {
      stageHeader: jest.fn(),
      separator: jest.fn(),
      progress: jest.fn(),
      outcome: jest.fn(),
      detail: jest.fn(),
      summaryBlock: jest.fn(),
    };

    const module = await Test.createTestingModule({
      providers: [
        FetcherAgent,
        { provide: FetchStageService, useValue: fetchStageService },
        { provide: CliPresenter, useValue: presenter },
      ],
    }).compile();

    agent = module.get(FetcherAgent);
    mockConsoleLog = jest.spyOn(console, 'log').mockImplementation();
  });

  afterEach(() => jest.restoreAllMocks());

  describe('execute', () => {
    it('delegates artifact fetching to FetchStageService', async () => {
      fetchStageService.fetchArtifact.mockResolvedValue({
        ticketKey: 'PROJ-123',
        content: '# PROJ-123: Fix auth flow',
        path: '/tmp/.wf/repo/jira/PROJ-123.md',
      });

      await agent.execute('PROJ-123', {
        trackerName: 'jira',
        baseDir: '/tmp/repo',
      });

      expect(fetchStageService.fetchArtifact).toHaveBeenCalledWith('PROJ-123', {
        trackerName: 'jira',
        baseDir: '/tmp/repo',
      });
      expect(presenter.stageHeader).toHaveBeenCalledWith(1, 'Fetch Ticket');
    });

    it('logs cached artifact warning when fromCache is true', async () => {
      fetchStageService.fetchArtifact.mockResolvedValue({
        ticketKey: 'PROJ-1',
        content: '# PROJ-1: Title',
        path: '/tmp/.wf/jira/PROJ-1.md',
        fromCache: true,
      });

      await agent.execute('PROJ-1', { trackerName: 'jira', baseDir: '/tmp' });

      expect(presenter.outcome).toHaveBeenCalledWith('warning', 'Using existing FETCH artifact: /tmp/.wf/jira/PROJ-1.md');
      expect(presenter.outcome).not.toHaveBeenCalledWith('success', 'Ticket fetched');
      expect(presenter.outcome).not.toHaveBeenCalledWith('success', 'Ticket refetched');
    });

    it('logs force-refetch messages when skipExisting is false', async () => {
      fetchStageService.fetchArtifact.mockResolvedValue({
        ticketKey: 'PROJ-2',
        content: '# PROJ-2: Title',
        path: '/tmp/.wf/jira/PROJ-2.md',
        fromCache: false,
      });

      await agent.execute('PROJ-2', {
        trackerName: 'jira',
        baseDir: '/tmp',
        skipExisting: false,
      });

      expect(presenter.outcome).toHaveBeenCalledWith('warning', '--force enabled; overwrote ticket artifact');
      expect(presenter.outcome).toHaveBeenCalledWith('success', 'Ticket refetched');
      expect(presenter.outcome).not.toHaveBeenCalledWith('warning', 'Using existing FETCH artifact: /tmp/.wf/jira/PROJ-2.md');
    });

    it('logs default fetch message for a fresh fetch', async () => {
      fetchStageService.fetchArtifact.mockResolvedValue({
        ticketKey: 'PROJ-3',
        content: '# PROJ-3: Title',
        path: '/tmp/.wf/jira/PROJ-3.md',
        fromCache: false,
      });

      await agent.execute('PROJ-3', { trackerName: 'jira', baseDir: '/tmp' });

      expect(presenter.outcome).toHaveBeenCalledWith('success', 'Ticket fetched');
      expect(presenter.outcome).not.toHaveBeenCalledWith('warning', '--force enabled; overwrote ticket artifact');
      expect(presenter.outcome).not.toHaveBeenCalledWith('warning', 'Using existing FETCH artifact: /tmp/.wf/jira/PROJ-3.md');
    });

    it('suppresses all output when silent is true', async () => {
      fetchStageService.fetchArtifact.mockResolvedValue({
        ticketKey: 'PROJ-4',
        content: '# PROJ-4: Title',
        path: '/tmp/.wf/jira/PROJ-4.md',
      });

      await agent.execute('PROJ-4', {
        trackerName: 'jira',
        baseDir: '/tmp',
        silent: true,
      });

      expect(mockConsoleLog).not.toHaveBeenCalled();
      expect(presenter.stageHeader).not.toHaveBeenCalled();
      expect(presenter.outcome).not.toHaveBeenCalled();
    });
  });
});
