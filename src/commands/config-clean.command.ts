import { SubCommand, CommandRunner, Option } from 'nest-commander';
import { Optional } from '@nestjs/common';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { colors } from '../common/presentation/theme';
import { SessionService } from '../common/session/session.service';
import type { SessionState } from '../common/types/session.schema';
import { ValidationError } from '../common/utils/errors';
import { executeAsyncWithCatch } from '../common/utils/execute-with-catch';
import { PromptService } from '../common/presentation/prompt.service';

type SessionPredicate = (s: SessionState) => boolean;

const createdBefore = (date: string): SessionPredicate => {
  const threshold = new Date(date);
  return s => new Date(s.createdAt) < threshold;
};

const createdAfter = (date: string): SessionPredicate => {
  const threshold = new Date(date);
  return s => new Date(s.createdAt) > threshold;
};

const matchesPattern = (pattern: string): SessionPredicate => {
  const regex = new RegExp(pattern);
  return s => regex.test(s.ticketKey);
};

interface ConfigCleanOptions {
  after?: string;
  before?: string;
  dryRun?: boolean;
  expired?: boolean;
  force?: boolean;
  pattern?: string;
  sessionId?: string;
  ticket?: string;
}

@SubCommand({
  name: 'clean',
  description: 'Delete session state files by ID, ticket key, date range, or pattern',
})
export class ConfigCleanCommand extends CommandRunner {
  constructor(
    private readonly sessionService: SessionService,
    private readonly promptService: PromptService,
    @Optional() private readonly presenter: CliPresenter = new CliPresenter()
  ) {
    super();
  }

  @Option({
    flags: '--after <date>',
    description: 'Delete sessions created after this ISO date',
  })
  parseAfter(val: string): string {
    return val;
  }

  @Option({
    flags: '--before <date>',
    description: 'Delete sessions created before this ISO date',
  })
  parseBefore(val: string): string {
    return val;
  }

  @Option({
    flags: '--dry-run',
    description: 'List matching sessions without deleting',
  })
  parseDryRun(): boolean {
    return true;
  }

  @Option({
    flags: '--expired',
    description: 'Delete all expired sessions (> configured TTL)',
  })
  parseExpired(): boolean {
    return true;
  }

  @Option({
    flags: '--force',
    description: 'Skip confirmation prompt (for non-interactive use)',
  })
  parseForce(): boolean {
    return true;
  }

  @Option({
    flags: '--pattern <regex>',
    description: 'Delete sessions whose ticket key matches this regex',
  })
  parsePattern(val: string): string {
    return val;
  }

  @Option({
    flags: '--session-id <id>',
    description: 'Delete a specific wf session by its UUID',
  })
  parseSessionId(val: string): string {
    return val;
  }

  @Option({
    flags: '--ticket <key>',
    description: 'Delete all sessions for a ticket key (exact match)',
  })
  parseTicket(val: string): string {
    return val;
  }

  async run(_passedParams: string[], options?: ConfigCleanOptions): Promise<void> {
    await executeAsyncWithCatch({
      fn: async () => {
        this.validateHasFilter(options);
        const sessions = await this.filterSessions(options);

        if (!sessions.length) {
          this.presenter.note('warning', 'No matching sessions found.', 0);
          return;
        }

        this.displayMatchedSessions(sessions);

        if (options?.dryRun) {
          this.presenter.note('warning', 'Dry run — no sessions deleted.', 0);
          return;
        }

        await this.confirmOrThrow(sessions.length, options?.force);
        const deletedCount = await this.deleteSessions(sessions);
        this.presenter.note('success', `Deleted ${deletedCount} session(s).`, 0);
      },
    });
  }

  private validateHasFilter(options?: ConfigCleanOptions): void {
    const hasFilter
      = options?.sessionId
        || options?.ticket
        || options?.before
        || options?.after
        || options?.pattern
        || options?.expired;

    if (!hasFilter) {
      throw new ValidationError(
        'At least one filter is required (--session-id, --ticket, --before, --after, --pattern, or --expired)',
      );
    }
  }

  private async filterSessions(options?: ConfigCleanOptions): Promise<SessionState[]> {
    const sessions = await this.sessionService.listSessions();
    const predicates = this.buildFilterPredicates(options);
    return sessions.filter(s => predicates.every(p => p(s)));
  }

  private buildFilterPredicates(options?: ConfigCleanOptions): SessionPredicate[] {
    const { sessionId, ticket, before, after, pattern, expired } = options ?? {};
    const predicates: SessionPredicate[] = [];

    if (sessionId) predicates.push(s => s.sessionId === sessionId);
    if (ticket) predicates.push(s => s.ticketKey === ticket);
    if (before) predicates.push(createdBefore(before));
    if (after) predicates.push(createdAfter(after));
    if (pattern) predicates.push(matchesPattern(pattern));
    if (expired) predicates.push(s => this.sessionService.isExpired(s));

    return predicates;
  }

  private displayMatchedSessions(sessions: SessionState[]): void {
    this.presenter.accent(colors.bold(`\nMatched ${sessions.length} session(s):\n`));
    for (const session of sessions) {
      const stageCount = Object.keys(session.stages).length;
      const status = this.sessionStatus(session);
      this.presenter.progress(
        `  ${session.ticketKey}  ${session.sessionId}  created: ${session.createdAt}  stages: ${stageCount}  status: ${status}`,
      );
    }
    this.presenter.blank();
  }

  private sessionStatus(session: SessionState): string {
    if (session.completedAt) return 'completed';
    if (this.sessionService.isExpired(session)) return 'expired';
    return 'active';
  }

  private async confirmOrThrow(count: number, force?: boolean): Promise<void> {
    if (force) return;
    if (!(process.stdout.isTTY && process.stdin.isTTY)) {
      throw new ValidationError('Non-interactive mode requires --force to delete sessions.');
    }
    const confirm = await this.promptService.confirm({ message: `Delete ${count} session(s)?`, default: false });
    if (confirm) return;
    this.presenter.note('warning', 'Aborted.', 0);
    throw new ValidationError('User cancelled deletion.');
  }

  private async deleteSessions(sessions: SessionState[]): Promise<number> {
    let deletedCount = 0;
    for (const session of sessions) {
      const deleted = await this.sessionService.deleteBySessionId(session.sessionId);
      if (deleted) deletedCount++;
    }
    return deletedCount;
  }
}
