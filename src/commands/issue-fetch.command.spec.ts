// Mock chalk before any imports
jest.mock('chalk', () => {
  const identity = (s: any) => s;
  const makeChain = () => {
    const chain: any = identity;
    for (const name of [
      'bold',
      'dim',
      'italic',
      'underline',
      'inverse',
      'strikethrough',
      'black',
      'red',
      'green',
      'yellow',
      'blue',
      'magenta',
      'cyan',
      'white',
      'gray',
      'grey',
    ]) {
      chain[name] = identity;
    }
    return chain;
  };
  const chalk = makeChain();
  chalk.bold = makeChain();
  return { default: chalk, ...chalk };
});

jest.mock('../common/utils/ensure-wf-home', () => ({
  ensureWfHome: jest.fn(),
}));

jest.mock('../agents/utils', () => {
  const actual = jest.requireActual('../agents/utils');
  return {
    ...actual,
    resolveRepoBasePath: jest.fn((repo?: string) =>
      repo ? path.join('/tmp/consumer-app', repo) : '/tmp/consumer-app',
    ),
  };
});

import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { IssueFetchCommand } from './issue-fetch.command';
import { IssueTrackerService } from '../integrations/issue-trackers/issue-tracker.service';
import { LoggerService } from '../common/logger/logger.service';
import { DryRunPreviewService } from '../common/preview/dry-run-preview.service';
import { FetchStageService } from '../workflows/stages/fetch-stage.service';
import * as os from 'os';
import * as path from 'path';
import { getWfHomeDir } from '../common/utils/wf-paths';
import { getJiraApiModeOverride, resetJiraApiModeOverride } from '../integrations/jira/jira-api-mode-override';
import { ValidationError } from '../common/utils/errors';
import { PromptService } from '../common/presentation/prompt.service';
import { createMockPromptService } from '../common/testing/prompt-service';

const mockPromptService = createMockPromptService();

const mockCwd = '/tmp/consumer-app';

async function buildCommand(): Promise<{
  command: IssueFetchCommand;
  fetchStageService: jest.Mocked<FetchStageService>;
}> {
  const module = await Test.createTestingModule({
    providers: [
      { provide: PromptService, useValue: mockPromptService },
      IssueFetchCommand,
      { provide: IssueTrackerService, useValue: {} },
      {
        provide: FetchStageService,
        useValue: {
          fetchTicket: jest.fn(),
        },
      },
      {
        provide: ConfigService,
        useValue: {
          get: jest.fn((key: string, defaultValue?: string) => {
            if (key === 'tracker') return 'jira';
            return defaultValue;
          }),
        },
      },
      {
        provide: LoggerService,
        useValue: {
          info: jest.fn(),
          warn: jest.fn(),
          error: jest.fn(),
          success: jest.fn(),
        },
      },
      {
        provide: DryRunPreviewService,
        useValue: {
          showHeader: jest.fn(),
          showSummary: jest.fn(),
          showValidationResult: jest.fn(),
          previewApiCall: jest.fn(),
          previewFileRead: jest.fn(),
          previewFileWrite: jest.fn(),
        },
      },
    ],
  }).compile();

  return {
    command: module.get(IssueFetchCommand),
    fetchStageService: module.get(FetchStageService),
  };
}

describe('IssueFetchCommand', () => {
  let cwdSpy: jest.SpyInstance;

  beforeEach(() => {
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(mockCwd);
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    resetJiraApiModeOverride();
    jest.restoreAllMocks();
  });

  it('validates and clears the Jira API mode between invocations', async () => {
    const { command } = await buildCommand();
    expect(command.parseJiraApiMode('scoped')).toBe('scoped');
    expect(command.parseJiraApiMode('legacy')).toBe('legacy');
    expect(() => command.parseJiraApiMode('invalid')).toThrow(ValidationError);
    await command.run(['TEST-1'], { jiraApiMode: 'scoped', dryRun: true, silent: true });
    expect(getJiraApiModeOverride()).toBe('scoped');
    await command.run(['TEST-1'], { dryRun: true, silent: true });
    expect(getJiraApiModeOverride()).toBeUndefined();
  });

  describe('parseRepos', () => {
    it('returns trimmed repo values from variadic option input', async () => {
      const { command } = await buildCommand();

      expect(command.parseRepos([' repo-a ', 'workspace/repo-b', ''] as any)).toEqual(['repo-a', 'workspace/repo-b']);
    });
  });

  describe('parseFormat', () => {
    it('accepts json|md|yaml|yml', async () => {
      const { command } = await buildCommand();

      expect(command.parseFormat('json')).toBe('json');
      expect(command.parseFormat('md')).toBe('md');
      expect(command.parseFormat('yaml')).toBe('yaml');
      expect(command.parseFormat('yml')).toBe('yml');
    });

    it('rejects xml', async () => {
      const { command } = await buildCommand();

      expect(() => command.parseFormat('xml')).toThrow('Invalid format');
    });
  });

  it('stores fetched artifacts under the cwd namespace by default', async () => {
    const { command } = await buildCommand();
    const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;

    await command.run(['PROJ-1'], { dryRun: true });

    const preview = dryRunPreview.previewFileWrite.mock.calls[0][0];
    expect(path.dirname(preview.filePath)).toBe(path.join(getWfHomeDir(), 'consumer-app', 'jira'));
  });

  it('stores fetched artifacts under the targeted repo namespace when --repos is provided', async () => {
    const { command } = await buildCommand();
    const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;

    await command.run(['PROJ-1'], { repos: ['repo-a'], dryRun: true });

    const preview = dryRunPreview.previewFileWrite.mock.calls[0][0];
    expect(path.dirname(preview.filePath)).toBe(path.join(getWfHomeDir(), 'repo-a', 'jira'));
  });

  it('stores fetched artifacts under the repo-name namespace for long-format repos', async () => {
    const { command } = await buildCommand();
    const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;

    await command.run(['PROJ-1'], {
      repos: ['workspace/repo-a'],
      dryRun: true,
    });

    const preview = dryRunPreview.previewFileWrite.mock.calls[0][0];
    expect(path.dirname(preview.filePath)).toBe(path.join(getWfHomeDir(), 'repo-a', 'jira'));
  });

  it('delegates live ticket retrieval to FetchStageService', async () => {
    const { command, fetchStageService } = await buildCommand();
    fetchStageService.fetchTicket.mockResolvedValue({
      key: 'PROJ-1',
      title: 'Fix auth flow',
      description: 'Restore auth flow',
      status: 'todo',
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run(['PROJ-1'], { repos: ['repo-a'] });

    expect(fetchStageService.fetchTicket).toHaveBeenCalledWith('PROJ-1', {
      trackerName: 'jira',
      repo: 'repo-a',
    });
    expect(writeFileSpy).toHaveBeenCalled();
  });

  it('prints no ignored-repos warning and fetches once when the same repo is repeated', async () => {
    const { command, fetchStageService } = await buildCommand();
    fetchStageService.fetchTicket.mockResolvedValue({
      key: 'PROJ-1', title: 'Fix auth flow', description: 'Restore auth flow', status: 'todo',
    } as any);
    jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    await command.run(['PROJ-1'], { repos: ['repo-a', 'repo-a'] });

    expect(fetchStageService.fetchTicket).toHaveBeenCalledTimes(1);
    expect(fetchStageService.fetchTicket.mock.calls[0][1]).toEqual({ trackerName: 'jira', repo: 'repo-a' });
    const printed = logSpy.mock.calls.map(call => String(call[0]));
    expect(printed.some(line => line.includes('Ignoring'))).toBe(false);
  });
});
