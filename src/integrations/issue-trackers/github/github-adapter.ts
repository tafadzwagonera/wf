import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Octokit } from '@octokit/rest';
import { IssueTrackerAdapter, IssueTrackerFeature, CreatePullRequestOptions } from '../issue-tracker-adapter.interface';
import { ValidationError } from '../../../common/utils/errors';
import {
  UniversalTicket,
  IssueTrackerTicketReference,
  TicketType,
  TicketPriority,
} from '../../../common/dto/universal-ticket.dto';
import { LoggerService } from '../../../common/logger/logger.service';
import { IssueTrackerConfigService } from '../issue-tracker-config.service';
import { isGitHubHost } from './github-host';

const getLabelName = (label: string | { name: string }): string =>
  typeof label === 'string' ? label : label.name;

@Injectable()
export class GitHubAdapter implements IssueTrackerAdapter {
  private readonly octokit: Octokit;
  private readonly defaultOwner?: string;
  private readonly defaultRepo?: string;
  private readonly baseUrl?: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly logger: LoggerService,
    private readonly issueTrackerConfig: IssueTrackerConfigService
  ) {
    const token = this.configService.get<string>('github.token');
    const defaultRepo = this.configService.get<string>('github.defaultRepo');
    this.baseUrl = this.configService.get<string>('github.baseUrl');
    if (defaultRepo) {
      const { owner, repo } = this.splitOwnerRepo(defaultRepo, 'github.defaultRepo');
      this.defaultOwner = owner;
      this.defaultRepo = repo;
    }
    this.octokit = this.initOctokit(token, Boolean(token || defaultRepo));
  }

  private initOctokit(token: string | undefined, hasPartialConfig: boolean): Octokit {
    if (!token && this.issueTrackerConfig.isTrackerEnabled('github', hasPartialConfig)) {
      this.logger.warn(
        'GitHub token not configured. Set github.token in wf.config.*; unauthenticated requests hit strict '
        + 'rate limits and cannot access private repositories.'
      );
    }
    return new Octokit({ auth: token || undefined, baseUrl: this.baseUrl || undefined });
  }

  private splitOwnerRepo(value: string, label: string): { owner: string; repo: string } {
    const parts = value.split('/');
    const [owner, repo] = parts;
    if (parts.length !== 2 || !owner || !repo) {
      throw new ValidationError(`Invalid ${label} "${value}". Expected "owner/repo".`);
    }
    return { owner, repo };
  }

  async createTicket(ticket: UniversalTicket): Promise<IssueTrackerTicketReference> {
    const { owner, repo } = this.parseProjectOrDefault(ticket.project);
    const response = await this.octokit.issues.create({
      owner, repo,
      title: ticket.title,
      body: ticket.description,
      labels: this.buildLabels(ticket),
      assignees: ticket.assignee ? [ticket.assignee] : undefined,
    });
    const { number, html_url } = response.data;
    return { tracker: 'github', id: number.toString(), key: `${owner}/${repo}#${number}`, url: html_url };
  }

  async getTicket(reference: string): Promise<UniversalTicket> {
    const { owner, repo, issueNumber } = this.parseReference(reference);
    const response = await this.octokit.issues.get({ owner, repo, issue_number: issueNumber });
    return this.mapGitHubIssueToUniversal(response.data, owner, repo);
  }

  async updateTicket(reference: string, updates: Partial<UniversalTicket>): Promise<void> {
    const { owner, repo, issueNumber } = this.parseReference(reference);
    await this.octokit.issues.update({
      owner,
      repo,
      issue_number: issueNumber,
      ...this.buildGitHubUpdateBody(updates),
    });
  }

  supports(feature: IssueTrackerFeature): boolean {
    const supportedFeatures = [
      IssueTrackerFeature.CREATE_TICKET,
      IssueTrackerFeature.GET_TICKET,
      IssueTrackerFeature.UPDATE_TICKET,
      IssueTrackerFeature.SEARCH_TICKETS,
      IssueTrackerFeature.GET_PULL_REQUEST,
      IssueTrackerFeature.CREATE_COMMENT,
      IssueTrackerFeature.ADD_LABELS,
      IssueTrackerFeature.ASSIGN_TICKET,
      IssueTrackerFeature.CREATE_PULL_REQUEST,
      IssueTrackerFeature.CREATE_INLINE_COMMENT,
    ];

    return supportedFeatures.includes(feature);
  }

  getTrackerName(): string {
    return 'github';
  }

  async createPullRequest(options: CreatePullRequestOptions): Promise<string> {
    const repoString = options.repo || this.configService.get<string>('github.defaultRepo') || '';

    const { owner, repo } = this.parseProjectOrDefault(repoString || undefined);

    const response = await this.octokit.pulls.create({
      owner,
      repo,
      title: options.title,
      body: options.body,
      head: options.head,
      base: options.base,
    });

    return response.data.html_url;
  }

  async getPullRequestBranches(url: string): Promise<{ sourceBranch: string; destinationBranch: string }> {
    const { owner, repo, prNumber } = this.parsePullRequestUrl(url);

    const response = await this.octokit.pulls.get({ owner, repo, pull_number: prNumber });

    return { sourceBranch: response.data.head.ref, destinationBranch: response.data.base.ref };
  }

  async getPullRequestDiff(url: string): Promise<string> {
    const { owner, repo, prNumber } = this.parsePullRequestUrl(url);

    const response = await this.octokit.pulls.get({
      owner,
      repo,
      pull_number: prNumber,
      mediaType: {
        format: 'diff',
      },
    });

    return response.data as unknown as string;
  }

  async createComment(reference: string, body: string): Promise<void> {
    if (isGitHubHost(reference, this.baseUrl) && reference.includes('/pull/')) {
      const { owner, repo, prNumber } = this.parsePullRequestUrl(reference);
      await this.octokit.issues.createComment({ owner, repo, issue_number: prNumber, body });
      return;
    }
    const { owner, repo, issueNumber } = this.parseReference(reference);
    await this.octokit.issues.createComment({ owner, repo, issue_number: issueNumber, body });
  }

  async createInlineComment(prUrl: string, filePath: string, line: number, body: string): Promise<void> {
    const { owner, repo, prNumber } = this.parsePullRequestUrl(prUrl);
    const { data } = await this.octokit.pulls.get({ owner, repo, pull_number: prNumber });
    await this.octokit.pulls.createReviewComment({
      owner,
      repo,
      pull_number: prNumber,
      commit_id: data.head.sha,
      path: filePath,
      line,
      side: 'RIGHT',
      body,
    });
  }

  async findPullRequestByTicketKey(ticketKey: string, repoOverride?: string): Promise<string | null> {
    const urls = await this.findPullRequestsByTicketKey(ticketKey, repoOverride);
    return urls[0] ?? null;
  }

  async findPullRequestsByTicketKey(ticketKey: string, repoOverride?: string): Promise<string[]> {
    const { owner, repo } = this.parseProjectOrDefault(repoOverride);
    const branchMatches = await this.findOpenPullRequestUrlsByBranch(owner, repo, ticketKey);
    const titleMatches = await this.searchPullRequestUrlsByTitle(owner, repo, ticketKey);
    const sortByNumber = (left: string, right: string) =>
      this.extractPullRequestNumber(left) - this.extractPullRequestNumber(right) || left.localeCompare(right);
    return [...new Set([...branchMatches, ...titleMatches])].sort(sortByNumber);
  }

  private async findOpenPullRequestUrlsByBranch(owner: string, repo: string, ticketKey: string): Promise<string[]> {
    const openPullRequests = await this.octokit.paginate(this.octokit.pulls.list, {
      owner, repo, state: 'open', per_page: 100,
    });
    return openPullRequests
      .filter(pullRequest => this.isBranchForTicketKey(pullRequest.head?.ref, ticketKey))
      .map(pullRequest => pullRequest.html_url);
  }

  private isBranchForTicketKey(branchRef: string | undefined, ticketKey: string): boolean {
    if (!branchRef) return false;
    return branchRef.endsWith(ticketKey) || branchRef.includes(`${ticketKey}__`);
  }

  private async searchPullRequestUrlsByTitle(owner: string, repo: string, ticketKey: string): Promise<string[]> {
    const response = await this.octokit.search.issuesAndPullRequests({
      q: `repo:${owner}/${repo} is:pr is:open "${ticketKey}"`, per_page: 50,
    });
    return response.data.items.map(item => item.html_url).filter(url => url?.includes('/pull/'));
  }

  async searchTickets(query: string): Promise<UniversalTicket[]> {
    const response = await this.octokit.search.issuesAndPullRequests({ q: query, per_page: 50 });
    return response.data.items.map(issue => {
      const [owner, repo] = issue.repository_url.split('/').slice(-2);
      return this.mapGitHubIssueToUniversal(issue as any, owner, repo);
    });
  }

  private parseProjectOrDefault(project?: string): { owner: string; repo: string } {
    if (project?.includes('/')) return this.splitOwnerRepo(project, 'repository');
    if (project && this.defaultOwner) return { owner: this.defaultOwner, repo: project };
    if (this.defaultOwner && this.defaultRepo) return { owner: this.defaultOwner, repo: this.defaultRepo };
    throw new ValidationError(
      'No GitHub repository specified and no default repository configured. '
      + 'Provide project as "owner/repo" or set github.defaultRepo in wf.config.*.'
    );
  }

  private parseReference(reference: string): { owner: string; repo: string; issueNumber: number } {
    if (reference.includes('/') && reference.includes('#')) {
      const [ownerRepo, number] = reference.split('#');
      const { owner, repo } = this.splitOwnerRepo(ownerRepo, 'issue reference');
      return { owner, repo, issueNumber: this.parseIssueNumber(number, reference) };
    }

    if (/^\d+$/.test(reference)) {
      if (!this.defaultOwner || !this.defaultRepo) {
        throw new ValidationError('Cannot use issue number without default repository configured');
      }
      return { owner: this.defaultOwner, repo: this.defaultRepo, issueNumber: Number.parseInt(reference, 10) };
    }

    throw new ValidationError(`Invalid GitHub issue reference: ${reference}`);
  }

  private parseIssueNumber(value: string, reference: string): number {
    const issueNumber = Number.parseInt(value, 10);
    if (Number.isNaN(issueNumber)) throw new ValidationError(`Invalid GitHub issue reference: ${reference}`);
    return issueNumber;
  }

  private parsePullRequestUrl(url: string): {
    owner: string;
    repo: string;
    prNumber: number;
  } {
    const match = isGitHubHost(url, this.baseUrl) ? /\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url) : null;
    if (!match) {
      throw new ValidationError(`Invalid GitHub PR URL: ${url}`);
    }

    return {
      owner: match[1],
      repo: match[2],
      prNumber: Number.parseInt(match[3], 10),
    };
  }

  private extractPullRequestNumber(url: string): number {
    const match = new RegExp(/\/pull\/(\d+)/).exec(url);
    return match ? Number.parseInt(match[1], 10) : Number.MAX_SAFE_INTEGER;
  }

  private mapGitHubIssueToUniversal(issue: any, owner: string, repo: string): UniversalTicket {
    const project = `${owner}/${repo}`;
    return new UniversalTicket({
      key: `${project}#${issue.number}`, title: issue.title,
      description: issue.body || '',
      type: this.extractTypeFromLabels(issue.labels as any[]), status: issue.state,
      priority: this.extractPriorityFromLabels(issue.labels as any[]),
      assignee: issue.assignee?.login, reporter: issue.user?.login,
      created: new Date(issue.created_at), updated: new Date(issue.updated_at),
      labels: issue.labels.map((l: any) => getLabelName(l)),
      project, trackerData: { githubNumber: issue.number, githubUrl: issue.html_url },
    });
  }

  private buildGitHubUpdateBody(updates: Partial<UniversalTicket>): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    if (updates.title) body.title = updates.title;
    if (updates.description !== undefined) body.body = updates.description;
    if (updates.status) body.state = updates.status === 'done' ? 'closed' : 'open';
    if (updates.labels) body.labels = updates.labels;
    if (updates.assignee) body.assignees = [updates.assignee];
    return body;
  }

  private buildLabels(ticket: UniversalTicket): string[] {
    const labels = [...(ticket.labels || [])];

    if (ticket.type) {
      labels.push(`type:${ticket.type}`);
    }
    if (ticket.priority) {
      labels.push(`priority:${ticket.priority}`);
    }

    return labels;
  }

  private extractTypeFromLabels(labels: any[]): TicketType {
    const typeLabel = labels.find(l => getLabelName(l).startsWith('type:'));
    if (typeLabel) return (getLabelName(typeLabel).replace('type:', '') as TicketType) || TicketType.TASK;

    const hasLabel = (name: string) => labels.some(l => getLabelName(l).toLowerCase() === name.toLowerCase());
    if (hasLabel('bug')) return TicketType.BUG;
    if (hasLabel('enhancement')) return TicketType.STORY;

    return TicketType.TASK;
  }

  private extractPriorityFromLabels(labels: any[]): TicketPriority {
    const priorityLabel = labels.find(l => getLabelName(l).startsWith('priority:'));
    if (priorityLabel) {
      return (getLabelName(priorityLabel).replace('priority:', '') as TicketPriority) || TicketPriority.MEDIUM;
    }
    return TicketPriority.MEDIUM;
  }
}
