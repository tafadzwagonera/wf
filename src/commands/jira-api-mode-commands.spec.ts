jest.mock('../common/utils/execute-with-catch', () => ({ executeAsyncWithCatch: jest.fn() }));
jest.mock('../common/utils/ensure-wf-home', () => ({ ensureWfHome: jest.fn() }));

import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { HttpService } from '@nestjs/axios';
import { of } from 'rxjs';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { IssueCommand } from './issue.command';
import { IssueFetchCommand } from './issue-fetch.command';
import { IssuePlanCommand } from './issue-plan.command';
import { IssueImplementCommand } from './issue-implement.command';
import { IssueCreateCommand } from './issue-create.command';
import { IssueReviewCommand } from '../review';
import { IssueCommitCommand } from './issue-commit.command';
import { IssueGenerateCommand } from './issue-generate.command';
import { GitService } from '../integrations/git/git.service';
import { ReviewResolutionDecisionService } from '../autopilot/resolution-decision.service';
import { PromptService } from '../common/presentation/prompt.service';
import { JiraService } from '../integrations/jira/jira.service';
import { LoggerService } from '../common/logger/logger.service';
import { IssueTrackerConfigService } from '../integrations/issue-trackers/issue-tracker-config.service';
import { JiraApiError, ValidationError } from '../common/utils/errors';
import { executeAsyncWithCatch } from '../common/utils/execute-with-catch';
import { getJiraApiModeOverride, resetJiraApiModeOverride } from '../integrations/jira/jira-api-mode-override';
import { getLoadedWfConfig, initializeWfConfig } from '../config/wf-config-loader';

const commands = [IssueCommand, IssueFetchCommand, IssuePlanCommand, IssueImplementCommand,
  IssueCreateCommand, IssueReviewCommand, IssueCommitCommand, IssueGenerateCommand];

const legacyIssueUrl = 'https://test.atlassian.net/rest/api/3/issue/TEST-1';
const scopedIssueUrl = 'https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/issue/TEST-1';

const readConfigValue = (key: string): unknown =>
  key.split('.').reduce<unknown>((value, part) => (value as Record<string, unknown> | undefined)?.[part],
    getLoadedWfConfig());

const readRequestedIssueUrl = async (): Promise<string> => {
  const mockHttpService = { get: jest.fn().mockReturnValue(of({ data: {} })) };
  const module = await Test.createTestingModule({
    providers: [
      JiraService,
      { provide: ConfigService, useValue: { get: readConfigValue } },
      { provide: HttpService, useValue: mockHttpService },
      { provide: LoggerService, useValue: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
      { provide: IssueTrackerConfigService, useValue: { isTrackerEnabled: jest.fn().mockReturnValue(true) } },
    ],
  }).compile();
  await expect(module.get(JiraService).getTicket('TEST-1')).rejects.toBeInstanceOf(JiraApiError);
  await module.close();
  return mockHttpService.get.mock.calls[0][0];
};

describe('Jira API mode on issue commands', () => {
  const configRoots = new Map<boolean, string>();
  let tempRoot: string;

  beforeAll(() => {
    tempRoot = fs.mkdtempSync(path.join(process.cwd(), '.jira-mode-config-'));
    for (const legacyApiMode of [true, false]) {
      const root = path.join(tempRoot, `legacy-${legacyApiMode}`);
      fs.mkdirSync(root);
      const config = {
        atlassian: {
          baseUrl: 'https://test.atlassian.net',
          email: 'test@example.com',
          jira: { apiToken: 'test-token', legacyApiMode, cloudId: 'cloud-1' },
        },
      };
      fs.writeFileSync(path.join(root, 'wf.config.js'), `module.exports = ${JSON.stringify(config)};`);
      configRoots.set(legacyApiMode, root);
    }
  });

  afterAll(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  afterEach(() => {
    resetJiraApiModeOverride();
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  const createCommand = async (Command: (typeof commands)[number]) => {
    const dependencies: Array<new (...args: never[]) => unknown> = Reflect.getMetadata('design:paramtypes', Command);
    const tokens = [...new Set([...dependencies, GitService, PromptService, ReviewResolutionDecisionService])];
    const module = await Test.createTestingModule({
      providers: [Command, ...tokens.map(token => ({ provide: token, useValue: {} }))],
    }).compile();
    return { module, command: module.get(Command) };
  };

  it.each(commands)('%s validates the mode value', async Command => {
    const { module, command } = await createCommand(Command);
    expect(command.parseJiraApiMode('legacy')).toBe('legacy');
    expect(command.parseJiraApiMode('scoped')).toBe('scoped');
    expect(() => command.parseJiraApiMode('invalid')).toThrow(ValidationError);
    await module.close();
  });

  it.each(commands)('%s clears the override when the flag is left out', async Command => {
    const { module, command } = await createCommand(Command);
    jest.mocked(executeAsyncWithCatch).mockResolvedValue([undefined, undefined]);
    await command.run(['TEST-1'] as [string], { jiraApiMode: 'scoped', silent: true });
    expect(getJiraApiModeOverride()).toBe('scoped');
    await command.run(['TEST-1'] as [string], { silent: true });
    expect(getJiraApiModeOverride()).toBeUndefined();
    await module.close();
  });

  describe.each(commands)('%s routes Jira requests', Command => {
    it.each([
      { legacyApiMode: true, jiraApiMode: undefined, expectedUrl: legacyIssueUrl },
      { legacyApiMode: false, jiraApiMode: undefined, expectedUrl: scopedIssueUrl },
      { legacyApiMode: true, jiraApiMode: 'scoped' as const, expectedUrl: scopedIssueUrl },
      { legacyApiMode: false, jiraApiMode: 'legacy' as const, expectedUrl: legacyIssueUrl },
      { legacyApiMode: true, jiraApiMode: 'legacy' as const, expectedUrl: legacyIssueUrl },
      { legacyApiMode: false, jiraApiMode: 'scoped' as const, expectedUrl: scopedIssueUrl },
    ])('config legacyApiMode=$legacyApiMode with flag $jiraApiMode requests $expectedUrl',
      async ({ legacyApiMode, jiraApiMode, expectedUrl }) => {
        const { module, command } = await createCommand(Command);
        let requestedUrl = '';
        jest.mocked(executeAsyncWithCatch).mockImplementation(async () => {
          await initializeWfConfig(configRoots.get(legacyApiMode));
          requestedUrl = await readRequestedIssueUrl();
          return [undefined, undefined];
        });
        await command.run(['TEST-1'] as [string], { jiraApiMode, silent: true });
        expect(executeAsyncWithCatch).toHaveBeenCalledTimes(1);
        expect(requestedUrl).toBe(expectedUrl);
        await module.close();
      });
  });
});
