import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { GitHubAdapter } from './github-adapter';
import { LoggerService } from '../../../common/logger/logger.service';
import { IssueTrackerConfigService } from '../issue-tracker-config.service';
import { IssueTrackerFeature } from '../issue-tracker-adapter.interface';
import { ValidationError } from '../../../common/utils/errors';

type MockConfig = Record<string, string | undefined>;

const createMockOctokit = () => ({
  issues: {
    create: jest.fn(),
    get: jest.fn(),
    update: jest.fn(),
    createComment: jest.fn().mockResolvedValue({ data: {} }),
  },
  pulls: {
    create: jest.fn(),
    get: jest.fn(),
    list: jest.fn(),
    createReviewComment: jest.fn().mockResolvedValue({ data: {} }),
  },
  search: { issuesAndPullRequests: jest.fn() },
  paginate: jest.fn(),
});

describe('GitHubAdapter', () => {
  const mockWarn = jest.fn();
  let mockOctokit: ReturnType<typeof createMockOctokit>;

  const createAdapter = async (config: MockConfig): Promise<GitHubAdapter> => {
    const module = await Test.createTestingModule({
      providers: [
        GitHubAdapter,
        { provide: ConfigService, useValue: { get: (key: string) => config[key] } },
        { provide: LoggerService, useValue: { warn: mockWarn, log: jest.fn(), error: jest.fn() } },
        { provide: IssueTrackerConfigService, useValue: { isTrackerEnabled: jest.fn().mockReturnValue(true) } },
      ],
    }).compile();
    const adapter = module.get(GitHubAdapter);
    mockOctokit = createMockOctokit();
    (adapter as any).octokit = mockOctokit;
    return adapter;
  };

  const defaultConfig: MockConfig = { 'github.token': 'token', 'github.defaultRepo': 'acme/widgets' };

  afterEach(() => {
    jest.restoreAllMocks();
    mockWarn.mockClear();
  });

  describe('constructor', () => {
    it.each(['widgets', 'acme/', '/widgets', 'a/b/c'])('rejects malformed defaultRepo %s', async defaultRepo => {
      await expect(createAdapter({ 'github.token': 'token', 'github.defaultRepo': defaultRepo })).rejects.toThrow(
        ValidationError
      );
    });

    it('warns about rate limits when only defaultRepo is set', async () => {
      await createAdapter({ 'github.defaultRepo': 'acme/widgets' });

      expect(mockWarn).toHaveBeenCalledTimes(1);
      expect(mockWarn.mock.calls[0][0]).toContain('rate limit');
    });

    it('passes github.baseUrl to Octokit', async () => {
      const module = await Test.createTestingModule({
        providers: [
          GitHubAdapter,
          {
            provide: ConfigService,
            useValue: {
              get: (key: string) =>
                ({ 'github.token': 'token', 'github.baseUrl': 'https://ghe.example.com/api/v3' })[key],
            },
          },
          { provide: LoggerService, useValue: { warn: mockWarn } },
          { provide: IssueTrackerConfigService, useValue: { isTrackerEnabled: jest.fn().mockReturnValue(true) } },
        ],
      }).compile();
      const octokit = module.get(GitHubAdapter)['octokit'];

      expect(octokit.request.endpoint.DEFAULTS.baseUrl).toBe('https://ghe.example.com/api/v3');
    });
  });

  describe('supports', () => {
    it('supports inline comments', async () => {
      const adapter = await createAdapter(defaultConfig);

      expect(adapter.supports(IssueTrackerFeature.CREATE_INLINE_COMMENT)).toBe(true);
    });
  });

  describe('tickets', () => {
    it('creates a ticket in the default repository', async () => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.issues.create.mockResolvedValue({ data: { number: 5, html_url: 'https://github.com/acme/widgets/issues/5' } });

      const reference = await adapter.createTicket({ title: 'T', description: 'D', labels: [] } as any);

      expect(mockOctokit.issues.create).toHaveBeenCalledWith(expect.objectContaining({ owner: 'acme', repo: 'widgets' }));
      expect(reference.key).toBe('acme/widgets#5');
    });

    it('gets a ticket by owner/repo#N', async () => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.issues.get.mockResolvedValue({
        data: { number: 12, title: 'Bug', body: 'b', state: 'open', labels: [], created_at: '2026-01-01', updated_at: '2026-01-02' },
      });

      const ticket = await adapter.getTicket('other/repo#12');

      expect(mockOctokit.issues.get).toHaveBeenCalledWith({ owner: 'other', repo: 'repo', issue_number: 12 });
      expect(ticket.key).toBe('other/repo#12');
    });

    it('resolves a bare issue number against defaultRepo', async () => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.issues.get.mockResolvedValue({
        data: { number: 7, title: 'Bug', body: 'b', state: 'open', labels: [], created_at: '2026-01-01', updated_at: '2026-01-02' },
      });

      await adapter.getTicket('7');

      expect(mockOctokit.issues.get).toHaveBeenCalledWith({ owner: 'acme', repo: 'widgets', issue_number: 7 });
    });

    it('throws ValidationError for a NaN issue number', async () => {
      const adapter = await createAdapter(defaultConfig);

      await expect(adapter.getTicket('acme/widgets#abc')).rejects.toThrow(ValidationError);
    });

    it('updates a ticket', async () => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.issues.update.mockResolvedValue({ data: {} });

      await adapter.updateTicket('acme/widgets#3', { title: 'New' });

      expect(mockOctokit.issues.update).toHaveBeenCalledWith({ owner: 'acme', repo: 'widgets', issue_number: 3, title: 'New' });
    });
  });

  describe('createPullRequest', () => {
    it('expands a bare repo to defaultOwner/repo', async () => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.pulls.create.mockResolvedValue({ data: { html_url: 'https://github.com/acme/other/pull/1' } });

      const url = await adapter.createPullRequest({ repo: 'other', title: 't', body: 'b', head: 'h', base: 'main' } as any);

      expect(mockOctokit.pulls.create).toHaveBeenCalledWith(expect.objectContaining({ owner: 'acme', repo: 'other' }));
      expect(url).toBe('https://github.com/acme/other/pull/1');
    });

    it('falls back to the full defaultRepo when no repo is given', async () => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.pulls.create.mockResolvedValue({ data: { html_url: 'u' } });

      await adapter.createPullRequest({ title: 't', body: 'b', head: 'h', base: 'main' } as any);

      expect(mockOctokit.pulls.create).toHaveBeenCalledWith(expect.objectContaining({ owner: 'acme', repo: 'widgets' }));
    });

    it.each(['acme/', '/widgets'])('rejects empty owner or repo part in %s', async repo => {
      const adapter = await createAdapter(defaultConfig);

      await expect(adapter.createPullRequest({ repo, title: 't', body: 'b', head: 'h', base: 'main' } as any)).rejects.toThrow(
        ValidationError
      );
    });
  });

  describe('createComment', () => {
    it('comments on a PR url', async () => {
      const adapter = await createAdapter(defaultConfig);

      await adapter.createComment('https://github.com/acme/widgets/pull/9', 'hello');

      expect(mockOctokit.issues.createComment).toHaveBeenCalledWith({ owner: 'acme', repo: 'widgets', issue_number: 9, body: 'hello' });
    });

    it('comments on an issue reference', async () => {
      const adapter = await createAdapter(defaultConfig);

      await adapter.createComment('acme/widgets#4', 'hello');

      expect(mockOctokit.issues.createComment).toHaveBeenCalledWith({ owner: 'acme', repo: 'widgets', issue_number: 4, body: 'hello' });
    });

    it('comments on an Enterprise PR url', async () => {
      const adapter = await createAdapter({ ...defaultConfig, 'github.baseUrl': 'https://ghe.example.com/api/v3' });

      await adapter.createComment('https://ghe.example.com/acme/widgets/pull/9', 'hello');

      expect(mockOctokit.issues.createComment).toHaveBeenCalledWith({ owner: 'acme', repo: 'widgets', issue_number: 9, body: 'hello' });
    });
  });

  describe('createInlineComment', () => {
    it('fetches the head SHA then posts a RIGHT-side review comment', async () => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.pulls.get.mockResolvedValue({ data: { head: { sha: 'abc123' } } });

      await adapter.createInlineComment('https://github.com/acme/widgets/pull/9', 'src/a.ts', 10, 'note');

      expect(mockOctokit.pulls.get).toHaveBeenCalledWith({ owner: 'acme', repo: 'widgets', pull_number: 9 });
      expect(mockOctokit.pulls.createReviewComment).toHaveBeenCalledWith({
        owner: 'acme',
        repo: 'widgets',
        pull_number: 9,
        commit_id: 'abc123',
        path: 'src/a.ts',
        line: 10,
        side: 'RIGHT',
        body: 'note',
      });
    });
  });

  describe('pull request discovery', () => {
    const prUrl = (n: number) => `https://github.com/acme/widgets/pull/${n}`;

    it('merges branch matches and title matches, de-duplicated and sorted', async () => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.paginate.mockResolvedValue([
        { html_url: prUrl(12), head: { ref: 'feature/acme/widgets#5__slug' } },
        { html_url: prUrl(3), head: { ref: 'unrelated' } },
        { html_url: prUrl(8), head: { ref: 'feature/acme/widgets#5__other' } },
      ]);
      mockOctokit.search.issuesAndPullRequests.mockResolvedValue({
        data: { items: [{ html_url: prUrl(8) }, { html_url: prUrl(2) }, { html_url: 'https://github.com/acme/widgets/issues/1' }] },
      });

      const urls = await adapter.findPullRequestsByTicketKey('acme/widgets#5');

      expect(urls).toEqual([prUrl(2), prUrl(8), prUrl(12)]);
      expect(mockOctokit.search.issuesAndPullRequests).toHaveBeenCalledTimes(1);
      expect(mockOctokit.paginate).toHaveBeenCalledWith(mockOctokit.pulls.list, expect.objectContaining({
        owner: 'acme',
        repo: 'widgets',
        state: 'open',
      }));
    });

    it.each([
      ['acme/widgets#5', 'feature/acme/widgets#50__slug'],
      ['PROJ-1', 'feature/PROJ-10__slug'],
    ])('does not match %s against the branch %s', async (ticketKey, ref) => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.paginate.mockResolvedValue([{ html_url: prUrl(9), head: { ref } }]);
      mockOctokit.search.issuesAndPullRequests.mockResolvedValue({ data: { items: [] } });

      await expect(adapter.findPullRequestsByTicketKey(ticketKey)).resolves.toEqual([]);
    });

    it('matches a branch that ends with the ticket key', async () => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.paginate.mockResolvedValue([{ html_url: prUrl(9), head: { ref: 'feature/acme/widgets#5' } }]);
      mockOctokit.search.issuesAndPullRequests.mockResolvedValue({ data: { items: [] } });

      await expect(adapter.findPullRequestsByTicketKey('acme/widgets#5')).resolves.toEqual([prUrl(9)]);
    });

    it('expands a bare repo override to defaultOwner/repo', async () => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.paginate.mockResolvedValue([]);
      mockOctokit.search.issuesAndPullRequests.mockResolvedValue({ data: { items: [] } });

      await adapter.findPullRequestsByTicketKey('5', 'other');

      expect(mockOctokit.search.issuesAndPullRequests.mock.calls[0][0].q).toContain('repo:acme/other');
    });

    it('findPullRequestByTicketKey returns the first match', async () => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.paginate.mockResolvedValue([{ html_url: prUrl(4), head: { ref: 'x/KEY-1__slug' } }]);
      mockOctokit.search.issuesAndPullRequests.mockResolvedValue({ data: { items: [] } });

      await expect(adapter.findPullRequestByTicketKey('KEY-1')).resolves.toBe(prUrl(4));
    });

    it('findPullRequestByTicketKey returns null without matches', async () => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.paginate.mockResolvedValue([]);
      mockOctokit.search.issuesAndPullRequests.mockResolvedValue({ data: { items: [] } });

      await expect(adapter.findPullRequestByTicketKey('KEY-1')).resolves.toBeNull();
    });
  });

  describe('getPullRequestBranches', () => {
    it('returns the source and destination branch names', async () => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.pulls.get.mockResolvedValue({ data: { head: { ref: 'feature/x' }, base: { ref: 'main' } } });

      const branches = await adapter.getPullRequestBranches('https://github.com/acme/widgets/pull/9');

      expect(branches).toEqual({ sourceBranch: 'feature/x', destinationBranch: 'main' });
      expect(mockOctokit.pulls.get).toHaveBeenCalledTimes(1);
      expect(mockOctokit.pulls.get.mock.calls[0][0]).toEqual({ owner: 'acme', repo: 'widgets', pull_number: 9 });
    });
  });

  describe('getPullRequestDiff', () => {
    it('requests the diff media type', async () => {
      const adapter = await createAdapter(defaultConfig);
      mockOctokit.pulls.get.mockResolvedValue({ data: 'diff --git' });

      const diff = await adapter.getPullRequestDiff('https://github.com/acme/widgets/pull/9');

      expect(mockOctokit.pulls.get).toHaveBeenCalledWith({
        owner: 'acme',
        repo: 'widgets',
        pull_number: 9,
        mediaType: { format: 'diff' },
      });
      expect(diff).toBe('diff --git');
    });

    it('rejects a non-GitHub url', async () => {
      const adapter = await createAdapter(defaultConfig);

      await expect(adapter.getPullRequestDiff('https://gitlab.com/a/b/pull/1')).rejects.toThrow(ValidationError);
    });
  });
});
