jest.mock('../common/utils/ensure-wf-home', () => ({
  ensureWfHome: jest.fn(),
}));

jest.mock('../agents/utils', () => {
  const actual = jest.requireActual('../agents/utils');
  return {
    ...actual,
    assertReposResolvable: jest.fn(),
    resolveRepoBasePath: jest.fn((repo?: string) =>
      repo ? path.join('/tmp/consumer-app', repo) : '/tmp/consumer-app',
    ),
    toRepoBasenames: jest.fn((repos: string[]) => repos.map(repo => path.basename(repo))),
  };
});

jest.mock('../common/utils/plan-artifact', () => {
  const actual = jest.requireActual('../common/utils/plan-artifact');
  return {
    ...actual,
    writePlanArtifactManifest: jest.fn().mockReturnValue('/tmp/manifest.json'),
  };
});

jest.mock('../common/utils/extract-figma-links', () => {
  const actual = jest.requireActual('../common/utils/extract-figma-links');
  return {
    extractFigmaLinks: actual.extractFigmaLinks,
    searchFigmaLinksForTicket: jest.fn().mockResolvedValue([]),
    resolvePostParseFigmaLinks: jest.fn().mockImplementation(
      (_content: string, autoLinks: string[]) => Promise.resolve(autoLinks)
    ),
  };
});

jest.mock('../common/utils/resolve-ui-design-screenshots', () => ({
  resolveUiDesignScreenshots: jest.fn().mockReturnValue([]),
}));

import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { IssuePlanCommand } from './issue-plan.command';
import { AiService } from '../integrations/ai/ai.service';
import { IssueTrackerService } from '../integrations/issue-trackers/issue-tracker.service';
import { LoggerService } from '../common/logger/logger.service';
import { CliPresenter } from '../common/presentation/cli-presenter.service';
import { DryRunPreviewService } from '../common/preview/dry-run-preview.service';
import { FetchStageService } from '../workflows/stages/fetch-stage.service';
import { PlanStageService } from './plan-stage.service';
import { hashPlanArtifactSources } from '../common/utils/plan-artifact';
import * as priorPlansModule from '../common/utils/detect-prior-plans';
import * as conventionsModule from '../common/utils/detect-repo-conventions';
import * as testInfraModule from '../common/utils/detect-test-infra';
import * as verifyModule from '../common/utils/verify-package-manager';
import * as YAML from 'yaml';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getWfHomeDir } from '../common/utils/wf-paths';
import { createTempDir as createManagedTempDir } from '../common/testing/temp-dir';
import { assertReposResolvable, resolveRepoBasePath } from '../agents/utils';
import { ValidationError } from '../common/errors/app.error';
import { ErrorHandler } from '../common/utils/error-handler';
import { restoreEnv, withEnv } from '../common/testing/env';
import { PromptService } from '../common/presentation/prompt.service';
import { createMockPromptService } from '../common/testing/prompt-service';
import * as bashFileChanges from '../integrations/ai/adapters/bash-file-changes';
import * as logFileWriter from '../common/logger/log-file-writer';

const mockPromptService = createMockPromptService();

const mockCwd = '/tmp/consumer-app';

async function buildCommand(): Promise<{
  command: IssuePlanCommand;
  fetchStageService: jest.Mocked<FetchStageService>;
  planStageService: jest.Mocked<PlanStageService>;
  logger: jest.Mocked<LoggerService>;
  presenter: jest.Mocked<CliPresenter>;
}> {
  const module = await Test.createTestingModule({
    providers: [
      { provide: PromptService, useValue: mockPromptService },
      IssuePlanCommand,
      {
        provide: AiService,
        useValue: {
          getProviderDisplayName: jest.fn().mockReturnValue('OpenAI'),
          getProviderEndpoint: jest.fn().mockReturnValue('/chat/completions'),
        },
      },
      { provide: IssueTrackerService, useValue: {} },
      {
        provide: FetchStageService,
        useValue: {
          fetchArtifact: jest.fn(),
          loadArtifact: jest.fn(),
        },
      },
      {
        provide: PlanStageService,
        useValue: {
          generatePlan: jest.fn(),
          enrichPlanWithDirectoryConfigs: jest.fn(),
          validateCachedPlan: jest.fn(),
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
        provide: CliPresenter,
        useValue: {
          stageHeader: jest.fn(),
          separator: jest.fn(),
          progress: jest.fn(),
          outcome: jest.fn(),
          detail: jest.fn(),
          summaryBlock: jest.fn(),
          note: jest.fn(),
          commandHeader: jest.fn(),
          printValue: jest.fn(),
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
    command: module.get(IssuePlanCommand),
    fetchStageService: module.get(FetchStageService),
    planStageService: module.get(PlanStageService),
    logger: module.get(LoggerService),
    presenter: module.get(CliPresenter),
  };
}

describe('IssuePlanCommand', () => {
  let cwdSpy: jest.SpyInstance;

  beforeEach(() => {
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(mockCwd);
    const { resolveRepoBasePath } = require('../agents/utils');
    (resolveRepoBasePath as jest.Mock).mockImplementation((repo?: string) =>
      repo ? path.join('/tmp/consumer-app', repo) : '/tmp/consumer-app',
    );
  });

  afterEach(() => {
    cwdSpy.mockRestore();
    jest.restoreAllMocks();
  });

  describe('every --repos token must resolve', () => {
    beforeEach(() => {
      (assertReposResolvable as jest.Mock).mockClear();
    });

    it('validates the full repos list before resolving the anchor', async () => {
      const { command } = await buildCommand();
      jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      jest.spyOn(ErrorHandler, 'handle').mockImplementation((() => undefined) as never);

      await command.run([], { ticketKey: 'PROJ-1', repos: ['a', 'b'], action: 'fix', silent: true });

      const mockAssert = assertReposResolvable as jest.Mock;
      expect(mockAssert).toHaveBeenCalledTimes(1);
      expect(mockAssert.mock.calls[0][0]).toEqual(['a', 'b']);
    });

    it('surfaces a ValidationError from the guard through ErrorHandler', async () => {
      const { command } = await buildCommand();
      const error = new ValidationError("Repository 'b' not found. Searched:");
      (assertReposResolvable as jest.Mock).mockImplementationOnce(() => {
        throw error;
      });
      jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      (resolveRepoBasePath as jest.Mock).mockClear();
      const handleSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation((() => undefined) as never);

      await command.run([], { ticketKey: 'PROJ-1', repos: ['a', 'b'], action: 'fix', silent: true });

      expect(handleSpy).toHaveBeenCalledTimes(1);
      expect(handleSpy.mock.calls[0][0]).toBe(error);
      expect(resolveRepoBasePath).not.toHaveBeenCalled();
    });
  });

  describe('GitHub ticket keys', () => {
    it('does not require --repos for an owner/repo#N key', async () => {
      const { command } = await buildCommand();

      expect(() =>
        (command as any).validatePlanInputs({ ticketKey: 'acme/widgets#5', tracker: 'github' })
      ).not.toThrow();
    });

    it('fails early for a bare issue number without github.defaultRepo', async () => {
      const { command } = await buildCommand();

      expect(() => (command as any).validatePlanInputs({ ticketKey: '5', tracker: 'github' })).toThrow(
        'github.defaultRepo'
      );
    });
  });

  describe('verifyFileStatuses for files deleted in the working tree', () => {
    const REPO_DIR = '/repos/wf-2026-12-17-abc';
    const DELETED_ENTRY = 'wf-2026-12-17-abc/src/commands/old.ts';

    const verifyDeletedEntry = async (committedContent: string | null) => {
      const { command, presenter } = await buildCommand();
      const headSpy = jest.spyOn(bashFileChanges, 'readHeadContent').mockReturnValue(committedContent);
      jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);
      const affected = [{ filePath: DELETED_ENTRY, status: 'to-delete' }];

      (command as any).verifyFileStatuses(affected, [], REPO_DIR);

      return { affected, presenter, headSpy };
    };

    it('keeps the to-delete status when git still tracks the file that is missing on disk', async () => {
      const { affected, presenter, headSpy } = await verifyDeletedEntry('export const old = 1;\n');

      expect(headSpy).toHaveBeenCalledWith(REPO_DIR, 'src/commands/old.ts');
      expect(affected[0].status).toBe('to-delete');
      expect(presenter.note).not.toHaveBeenCalledWith('warning', expect.stringContaining('correcting to "not-found"'));
    });

    it('corrects to-delete to not-found when the file is missing on disk and unknown to git', async () => {
      const { affected, presenter } = await verifyDeletedEntry(null);

      expect(affected[0].status).toBe('not-found');
      expect(presenter.note).toHaveBeenCalledWith('warning', expect.stringContaining('correcting to "not-found"'));
    });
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

  describe('option metadata', () => {
    it('does not expose a --prompt option', () => {
      const proto = IssuePlanCommand.prototype as any;
      expect(proto.parsePrompt).toBeUndefined();
    });
  });

  describe('parseFigma', () => {
    it('returns true', async () => {
      const { command } = await buildCommand();
      expect((command as any).parseFigma()).toBe(true);
    });
  });

  describe('formatPlanAsMarkdown step intents', () => {
    const basePlan = {
      action: 'fix', estimatedComplexity: 'low', summary: 'S',
      steps: [{ description: 'First' }, { description: 'Second' }],
    };
    const withIntent = (intent: string) => ({
      ...basePlan,
      steps: [{ description: 'First' }, { description: 'Second', intent }],
    });

    it('emits an Intent line only under the step that has one', async () => {
      const { command } = await buildCommand();

      const md = (command as any).formatPlanAsMarkdown(withIntent('goal'));

      expect(md).toContain('1. First\n2. Second\n   Intent: goal\n\n');
      expect(md).not.toContain('1. First\n   Intent:');
    });

    it('collapses newlines inside an intent so it cannot start a phantom step', async () => {
      const { command } = await buildCommand();

      const md = (command as any).formatPlanAsMarkdown(withIntent('goal\n3. fake'));

      expect(md).toContain('2. Second\n   Intent: goal 3. fake\n');
    });

    it('renders a plan without intents exactly as before', async () => {
      const { command } = await buildCommand();

      const md = (command as any).formatPlanAsMarkdown(basePlan);

      expect(md).toBe(
        '# Implementation Plan\n\n**Action:** fix\n**Complexity:** low\n\n## Summary\n\nS\n\n## Steps\n\n1. First\n2. Second\n\n'
      );
    });

    it('round-trips step intents through the markdown parser', async () => {
      const { command } = await buildCommand();
      const md = (command as any).formatPlanAsMarkdown(withIntent('goal'));

      const parsed = require('../common/utils/plan-artifact').parsePlanArtifact(md, '/tmp/plan.md');

      expect(parsed.steps).toEqual([{ description: 'First' }, { description: 'Second', intent: 'goal' }]);
    });
  });

  describe('formatPlanAsMarkdown risk evidence', () => {
    const plan = {
      action: 'fix', estimatedComplexity: 'low', summary: 'S',
      steps: [{ description: 'First' }],
      risks: [{
        description: 'Breaks consumers', severity: 'high', risk: 0.5,
        evidence: [{ file: 'src/a.ts', line: 3, note: 'imports guard' }],
      }],
    };

    it('renders evidence as indented sub-lines under the risk', async () => {
      const { command } = await buildCommand();

      const md = (command as any).formatPlanAsMarkdown(plan);

      expect(md).toContain('- [high, risk 0.5] Breaks consumers\n  - Evidence: src/a.ts:3 \u2014 imports guard\n');
    });

    it('re-parses to the same description and severity and drops the evidence', async () => {
      const { command } = await buildCommand();
      const md = (command as any).formatPlanAsMarkdown(plan);

      const parsed = require('../common/utils/plan-artifact').parsePlanArtifact(md, '/tmp/plan.md');

      expect(parsed.risks).toEqual([{ description: 'Breaks consumers', severity: 'high', risk: 0.5 }]);
    });
  });

  it('stores custom-mode plans under the artifact repo namespace when --repos is absent', async () => {
    const { command } = await buildCommand();
    const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;
    const artifactPath = path.join(getWfHomeDir(), 'consumer-app', 'bar.md');
    const existsSyncSpy = jest.spyOn(require('fs'), 'existsSync').mockImplementation((input: string) => {
      return String(input) === artifactPath;
    });
    const statSyncSpy = jest.spyOn(require('fs'), 'statSync').mockReturnValue({ size: 1024 });

    await command.run([], {
      action: 'fix',
      customPlan: 'bar.md',
      dryRun: true,
    });

    const readPreview = dryRunPreview.previewFileRead.mock.calls[0][0];
    const writePreview = dryRunPreview.previewFileWrite.mock.calls[0][0];

    expect(readPreview.filePath).toBe(artifactPath);
    expect(path.dirname(writePreview.filePath)).toBe(path.join(getWfHomeDir(), 'consumer-app'));

    existsSyncSpy.mockRestore();
    statSyncSpy.mockRestore();
  });

  it('stores custom-mode plans under the targeted repo artifact namespace when --repos is provided', async () => {
    const { command } = await buildCommand();
    const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;
    const artifactPath = path.join(getWfHomeDir(), 'repo-a', 'bar.md');
    const existsSyncSpy = jest.spyOn(require('fs'), 'existsSync').mockImplementation((input: string) => {
      return String(input) === artifactPath;
    });
    const statSyncSpy = jest.spyOn(require('fs'), 'statSync').mockReturnValue({ size: 1024 });

    await command.run([], {
      action: 'fix',
      customPlan: 'bar.md',
      repos: ['repo-a'],
      dryRun: true,
    });

    const readPreview = dryRunPreview.previewFileRead.mock.calls[0][0];
    const writePreview = dryRunPreview.previewFileWrite.mock.calls[0][0];

    expect(readPreview.filePath).toBe(artifactPath);
    expect(path.dirname(writePreview.filePath)).toBe(path.join(getWfHomeDir(), 'repo-a'));

    existsSyncSpy.mockRestore();
    statSyncSpy.mockRestore();
  });

  it('uses only the first --repos value for a custom plan and warns about the rest', async () => {
    const { command, logger } = await buildCommand();
    const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;
    const firstRepoArtifact = path.join(getWfHomeDir(), 'repo-a', 'bar.md');
    const secondRepoArtifact = path.join(getWfHomeDir(), 'repo-b', 'bar.md');
    const existsSyncSpy = jest.spyOn(require('fs'), 'existsSync').mockImplementation((input: string) => {
      return [firstRepoArtifact, secondRepoArtifact].includes(String(input));
    });
    const statSyncSpy = jest.spyOn(require('fs'), 'statSync').mockReturnValue({ size: 1024 });

    await command.run([], { action: 'fix', customPlan: 'bar.md', repos: ['repo-a', 'repo-b'], dryRun: true });

    expect(dryRunPreview.previewFileRead.mock.calls[0][0].filePath).toBe(firstRepoArtifact);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('ignoring: repo-b'));

    existsSyncSpy.mockRestore();
    statSyncSpy.mockRestore();
  });

  it('does not warn when a custom plan receives a single --repos value', async () => {
    const { command, logger } = await buildCommand();
    const existsSyncSpy = jest.spyOn(require('fs'), 'existsSync').mockReturnValue(true);
    const statSyncSpy = jest.spyOn(require('fs'), 'statSync').mockReturnValue({ size: 1024 });

    await command.run([], { action: 'fix', customPlan: 'bar.md', repos: ['repo-a'], dryRun: true });

    expect(logger.warn).not.toHaveBeenCalled();

    existsSyncSpy.mockRestore();
    statSyncSpy.mockRestore();
  });

  it('throws when custom source is not found in the artifact repository', async () => {
    await buildCommand();
    const { resolveCustomSourcePath } = require('../common/utils/custom-source');
    const existsSyncSpy = jest.spyOn(require('fs'), 'existsSync').mockReturnValue(false);

    expect(() => resolveCustomSourcePath('missing.md', '/tmp/consumer-app')).toThrow(
      expect.objectContaining({
        name: 'AppError',
        code: 'FILE_SYSTEM_ERROR',
        message: expect.stringContaining('not found in artifact repository'),
      }),
    );

    existsSyncSpy.mockRestore();
  });

  it('resolves subdirectory-prefixed sources from the artifact repository', async () => {
    await buildCommand();
    const { resolveCustomSourcePath } = require('../common/utils/custom-source');
    const artifactCandidate = path.join(getWfHomeDir(), 'consumer-app', 'jira', 'ticket.md');
    const existsSyncSpy = jest.spyOn(require('fs'), 'existsSync').mockImplementation((input: string) => {
      return String(input) === artifactCandidate;
    });

    const resolvedPath = resolveCustomSourcePath('jira/ticket.md', '/tmp/consumer-app');

    expect(resolvedPath).toBe(artifactCandidate);

    existsSyncSpy.mockRestore();
  });

  it('rejects --ticket-key + --custom-plan together', async () => {
    const { command } = await buildCommand();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await command.run([], {
      action: 'feature',
      ticketKey: 'PROJ-1',
      customPlan: 'bar.md',
    } as any);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain('--custom-plan');

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('rejects non-markdown custom sources', async () => {
    const { command } = await buildCommand();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await command.run([], {
      action: 'feature',
      customPlan: 'jira/bar.yaml',
    } as any);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain('Markdown');

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('stores ticket-mode plans under the targeted repo namespace when --repos is provided', async () => {
    const { command } = await buildCommand();
    const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;

    await command.run([], {
      action: 'fix',
      ticketKey: 'PROJ-1',
      repos: ['repo-a'],
      dryRun: true,
    });

    const ticketPreview = dryRunPreview.previewFileWrite.mock.calls[0][0];
    const planPreview = dryRunPreview.previewFileWrite.mock.calls[1][0];
    const expectedDir = path.join(getWfHomeDir(), 'repo-a', 'jira');

    expect(path.dirname(ticketPreview.filePath)).toBe(expectedDir);
    expect(path.dirname(planPreview.filePath)).toBe(expectedDir);
  });

  it('writes hashed ticket-mode plan filenames in dry-run mode', async () => {
    const { command } = await buildCommand();
    const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;

    await command.run([], {
      action: 'fix',
      ticketKey: 'PROJ-1',
      repos: ['repo-a'],
      dryRun: true,
    });

    const planPreview = dryRunPreview.previewFileWrite.mock.calls[1][0];
    expect(path.basename(planPreview.filePath)).toMatch(
      new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${hashPlanArtifactSources(['PROJ-1'])}-fix-plan\\.json$`),
    );
  });

  it('stores ticket-mode plans under the repo-name namespace for long-format repos', async () => {
    const { command } = await buildCommand();
    const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;

    await command.run([], {
      action: 'fix',
      ticketKey: 'PROJ-1',
      repos: ['workspace/repo-a'],
      dryRun: true,
    });

    const ticketPreview = dryRunPreview.previewFileWrite.mock.calls[0][0];
    const planPreview = dryRunPreview.previewFileWrite.mock.calls[1][0];
    const expectedDir = path.join(getWfHomeDir(), 'repo-a', 'jira');

    expect(path.dirname(ticketPreview.filePath)).toBe(expectedDir);
    expect(path.dirname(planPreview.filePath)).toBe(expectedDir);
  });

  it('delegates ticket retrieval and plan generation to stage services in live ticket mode', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
        verification: {
          targeted: [
            {
              id: 'manual-auth-smoke',
              run: 'node -e "require(\'node:assert\').ok(true)"',
              policy: 'enforced',
            },
          ],
        },
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(fetchStageService.fetchArtifact).toHaveBeenCalledWith('PROJ-1', {
      trackerName: 'jira',
      repo: 'repo-a',
      baseDir: '/tmp/consumer-app/repo-a',
    });
    expect(planStageService.generatePlan).toHaveBeenCalledWith(
      '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      expect.objectContaining({
        action: 'fix',
        ticketKey: 'PROJ-1',
        affectedRepositories: ['repo-a'],
        repoDir: '/tmp/consumer-app/repo-a',
      }),
    );
    expect(writeFileSpy).toHaveBeenCalled();
    expect(String(writeFileSpy.mock.calls[0][1])).toContain('"verification"');
  });

  it('plans a repeated repo once and tells the planner about it once', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1', content: '# PROJ-1: Fix login', path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-1', content: '# PROJ-1: Fix login', path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix', summary: 'Fix login', estimatedComplexity: 'low',
        steps: [{ description: 'Fix it' }], affectedFiles: ['repo-a/src/auth.ts'], affectedRepositories: ['repo-a'],
      },
    } as any);
    jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a', 'repo-a'] });

    expect(planStageService.generatePlan).toHaveBeenCalledTimes(1);
    expect(planStageService.generatePlan.mock.calls[0][1].affectedRepositories).toEqual(['repo-a']);
  });

  it('extracts Figma links once and threads them into both the plan prompt and the manifest', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const ticketContent = '# PROJ-2: Style the card\n\nSee https://figma.com/design/abc123/Card for the frame.';
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-2', content: ticketContent, path: '/tmp/.wf/repo-a/jira/PROJ-2.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-2', content: ticketContent, path: '/tmp/.wf/repo-a/jira/PROJ-2.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix', summary: 'Style the card', estimatedComplexity: 'low',
        steps: [{ description: 'Match the frame' }], affectedFiles: ['repo-a/src/Card.vue'],
        affectedRepositories: ['repo-a'],
      },
    } as any);
    jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);
    const { writePlanArtifactManifest } = jest.requireMock('../common/utils/plan-artifact');

    await command.run([], { action: 'fix', ticketKey: 'PROJ-2', repos: ['repo-a'], figma: true });

    expect(planStageService.generatePlan).toHaveBeenCalledWith(
      ticketContent,
      expect.objectContaining({ figmaLinks: ['https://figma.com/design/abc123/Card'] }),
    );
    expect(writePlanArtifactManifest).toHaveBeenCalledWith(
      expect.objectContaining({ figmaLinks: ['https://figma.com/design/abc123/Card'] }),
    );
  });

  it('passes repo discovery context to generatePlan', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const mockPriorPlans = {
      plans: [
        {
          title: 'prior plan',
          summary: 'prior plan',
          filename: '2026-07-01-abc123-fix-plan.json',
          keywords: ['auth'],
          steps: [{ description: 'Inspect auth' }],
          action: 'fix',
          estimatedComplexity: 'medium',
          ticketKey: 'PROJ-1',
        },
      ],
      repoName: 'repo-a',
    };
    const mockPlanCorrelation = { matches: [], repoName: 'repo-a' };
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
        verification: {
          targeted: [
            {
              id: 'manual-auth-smoke',
              run: 'node -e "require(\'node:assert\').ok(true)"',
              policy: 'enforced',
            },
          ],
        },
      },
    } as any);
    jest.spyOn(priorPlansModule, 'detectPriorPlans').mockReturnValue(mockPriorPlans as any);
    jest.spyOn(priorPlansModule, 'correlatePlans').mockReturnValue(mockPlanCorrelation as any);

    jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(planStageService.generatePlan).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        action: 'fix',
        ticketKey: 'PROJ-1',
        affectedRepositories: ['repo-a'],
        repoDir: '/tmp/consumer-app/repo-a',
        planCorrelation: mockPlanCorrelation,
        priorPlans: mockPriorPlans,
      }),
    );
  });

  it('validates an existing plan instead of regenerating it', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    jest.spyOn(require('fs'), 'existsSync').mockReturnValue(true);
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(planStageService.validateCachedPlan).toHaveBeenCalledWith(
      expect.stringContaining('.json'), '/tmp/consumer-app/repo-a',
    );
    expect(planStageService.generatePlan).not.toHaveBeenCalled();
  });

  it('passes plan correlation and raw prior plans in custom-source mode', async () => {
    const { command, planStageService } = await buildCommand();
    const customSourcePath = path.join(getWfHomeDir(), 'consumer-app', 'bar.md');
    const mockPriorPlans = {
      plans: [
        {
          title: 'prior plan',
          summary: 'prior plan',
          filename: '2026-07-01-abc123-fix-plan.json',
          keywords: ['auth'],
          steps: [{ description: 'Inspect auth' }],
          action: 'fix',
          estimatedComplexity: 'medium',
          ticketKey: null,
        },
      ],
      repoName: 'consumer-app',
    };
    const mockPlanCorrelation = { matches: [], repoName: 'consumer-app' };
    const existsSyncSpy = jest.spyOn(require('fs'), 'existsSync').mockImplementation((input: string) => {
      const filePath = String(input);
      return filePath === customSourcePath || filePath === path.join(getWfHomeDir(), 'consumer-app');
    });
    const readFileSyncSpy = jest
      .spyOn(require('fs'), 'readFileSync')
      .mockImplementation((input: fs.PathOrFileDescriptor) => {
        if (String(input) === customSourcePath) {
          return '# Custom issue\n\nRestore auth flow';
        }
        return '';
      });
    jest.spyOn(priorPlansModule, 'detectPriorPlans').mockReturnValue(mockPriorPlans as any);
    jest.spyOn(priorPlansModule, 'correlatePlans').mockReturnValue(mockPlanCorrelation as any);
    jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['consumer-app/src/auth.ts'],
        affectedRepositories: ['consumer-app'],
      },
    } as any);

    await command.run([], { action: 'fix', customPlan: 'bar.md' });

    expect(planStageService.generatePlan).toHaveBeenCalledWith(
      '# Custom issue\n\nRestore auth flow',
      expect.objectContaining({
        action: 'fix',
        affectedRepositories: ['consumer-app'],
        repoDir: '/tmp/consumer-app',
        planCorrelation: mockPlanCorrelation,
        priorPlans: mockPriorPlans,
      }),
    );

    existsSyncSpy.mockRestore();
    readFileSyncSpy.mockRestore();
  });

  it('rejects a generated ticket-mode plan with placeholder repository metadata', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);

    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-name/src/auth.ts'],
        affectedRepositories: ['repo-name'],
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(writeFileSpy).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain(
      'placeholder repository metadata',
    );

    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('rejects affectedFilesContext with placeholder prefix', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);

    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedFilesContext: ['repo-name/package.json'],
        affectedRepositories: ['repo-a'],
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(writeFileSpy).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain(
      'placeholder repository metadata found in affectedFilesContext',
    );

    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('rejects affectedFilesContext with invalid repo prefix', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);

    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedFilesContext: [{ filePath: 'repo-b/package.json', status: 'found' }],
        affectedRepositories: ['repo-a'],
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(writeFileSpy).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain(
      'affectedFilesContext must use explicit repository prefixes',
    );

    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('rejects affectedFilesContext entries with to-create status', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);

    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedFilesContext: [{ filePath: 'repo-a/package.json', status: 'to-create' }],
        affectedRepositories: ['repo-a'],
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(writeFileSpy).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain(
      'cannot have status "to-create"',
    );

    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('rejects a generated ticket-mode plan with a non-asserted failing verification command', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);

    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
        verification: {
          targeted: [
            {
              id: 'criteria-txt-rejected',
              run: 'wf issue:review --criteria criteria.txt',
              policy: 'enforced',
              reason: 'Expect command to fail for non-Markdown criteria',
            },
          ],
        },
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(writeFileSpy).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain(
      'must assert expected failure inside the command',
    );

    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('recomputes estimatedComplexity from the final validated plan before saving', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);

    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'high',
        steps: [{ description: 'Update the login handler in repo-a/src/auth.ts.' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    const savedPlan = JSON.parse(writeFileSpy.mock.calls[0][1] as string);
    expect(savedPlan.estimatedComplexity).toBe('low');
  });

  it('rejects rename steps that omit the replacement target', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);

    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Rename AuthService in repo-a/src/auth.ts.' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(writeFileSpy).toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalledWith(1);
    expect(consoleLogSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain('rename-target-required');

    const savedPlanContent = writeFileSpy.mock.calls[0][1] as string;
    const savedPlan = JSON.parse(savedPlanContent);
    expect(savedPlan.risks).toBeDefined();
    expect(savedPlan.risks.some((r: { description: string }) => /\[plan-quality\].*rename-target-required/.test(r.description))).toBe(true);

    consoleLogSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('rejects targeted verification commands outside the detected allowlist', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);

    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
        verification: {
          targeted: [
            {
              id: 'non-allowlisted-command',
              run: 'ruby -e "puts 1"',
              policy: 'enforced',
            },
          ],
        },
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(writeFileSpy).toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalledWith(1);
    expect(consoleLogSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain('verification-allowlist');

    const savedPlanContent = writeFileSpy.mock.calls[0][1] as string;
    const savedPlan = JSON.parse(savedPlanContent);
    expect(savedPlan.risks).toBeDefined();
    expect(savedPlan.risks.some((r: { description: string }) => /\[plan-quality\].*verification-allowlist/.test(r.description))).toBe(true);

    consoleLogSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('does not duplicate plan-quality risks already recorded by the plan stage', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);

    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });

    const generatedPlan = {
      action: 'fix' as const,
      summary: 'Fix login',
      estimatedComplexity: 'medium' as const,
      steps: [{ description: 'Inspect auth' }],
      affectedFiles: ['repo-a/src/auth.ts'],
      affectedRepositories: ['repo-a'],
      verification: {
        targeted: [
          {
            id: 'non-allowlisted-command',
            run: 'ruby -e "puts 1"',
            policy: 'enforced' as const,
          },
        ],
      },
    };

    const { validatePlanQuality } = require('./plan-quality');
    const violations = validatePlanQuality({ plan: generatedPlan as any });
    const verificationAllowlistViolation = violations.find(v => v.ruleId === 'verification-allowlist');
    const expectedRiskDescription = `[plan-quality] [${verificationAllowlistViolation?.ruleId}] ${verificationAllowlistViolation?.message}`;

    planStageService.generatePlan.mockResolvedValue({
      plan: {
        ...generatedPlan,
        risks: [{ description: expectedRiskDescription, severity: 'medium' }],
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(planStageService.generatePlan).toHaveBeenCalled();
    expect(writeFileSpy).toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalledWith(1);

    const savedPlanContent = writeFileSpy.mock.calls[0][1] as string;
    const savedPlan = JSON.parse(savedPlanContent);
    expect(savedPlan.risks).toBeDefined();
    const hasRisk = (r: { description: string }): boolean => r.description === expectedRiskDescription;
    const matchingRisks = savedPlan.risks.filter(hasRisk);
    expect(matchingRisks).toHaveLength(1);

    consoleLogSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('rejects test guidance that conflicts with detected repo conventions', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const repoDir = createManagedTempDir('plan-quality');
    const repoPath = path.join(repoDir, 'repo-a');
    fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoPath, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }));
    fs.writeFileSync(
      path.join(repoPath, 'src', 'auth.spec.ts'),
      'afterEach(() => { jest.restoreAllMocks(); });\nconst mockUser = {};\nconst createMockUser = () => mockUser;\n',
    );

    const { resolveRepoBasePath } = require('../agents/utils');
    (resolveRepoBasePath as jest.Mock).mockImplementation((repo?: string) =>
      repo ? path.join(repoDir, repo) : repoDir,
    );

    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Add repo-a/src/auth/auth.service.test.ts with afterEach(() => jest.resetAllMocks()).' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(writeFileSpy).toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalledWith(1);
    expect(consoleLogSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain('mock-cleanup-convention');

    const savedPlanContent = writeFileSpy.mock.calls[0][1] as string;
    const savedPlan = JSON.parse(savedPlanContent);
    expect(savedPlan.risks).toBeDefined();
    expect(savedPlan.risks.some((r: { description: string }) => /\[plan-quality\].*mock-cleanup-convention/.test(r.description))).toBe(true);

    consoleLogSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('normalizes targeted verification commands that redundantly cd into the selected repo', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
        verification: {
          targeted: [
            {
              id: 'repo-relative-test',
              run: 'cd repo-a && node -e "require(\'node:assert\').ok(true)"',
              policy: 'enforced',
            },
            {
              id: 'absolute-repo-test',
              run: 'cd /tmp/consumer-app/repo-a && node -e "process.exit(0)"',
              policy: 'enforced',
            },
          ],
        },
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    const writtenPlan = JSON.parse(String(writeFileSpy.mock.calls[0][1]));
    expect(writtenPlan.verification.targeted).toEqual([
      expect.objectContaining({
        id: 'repo-relative-test',
        run: 'node -e "require(\'node:assert\').ok(true)"',
      }),
      expect.objectContaining({
        id: 'absolute-repo-test',
        run: 'node -e "process.exit(0)"',
      }),
    ]);
  });

  it('normalizes phase verifyAfter checkpoints that redundantly cd into the selected repo', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
        verification: {
          targeted: [
            {
              id: 'phase-test',
              run: 'cd repo-a && node -e "process.exit(0)"',
              policy: 'enforced',
            },
          ],
        },
        phases: [
          {
            label: 'One',
            stepIndices: [0],
            filePaths: ['repo-a/src/auth.ts'],
            verifyAfter: ['cd repo-a && node -e "process.exit(0)"  '],
          },
        ],
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(writeFileSpy).toHaveBeenCalled();
    const planCall = writeFileSpy.mock.calls.find(call => {
      const path = String(call[0]);
      return path.endsWith('.json') || path.endsWith('.md');
    });
    expect(planCall).toBeDefined();
    const writtenPlan = JSON.parse(String(planCall?.[1]));
    expect(writtenPlan.phases[0].verifyAfter).toEqual(['node -e "process.exit(0)"']);
    expect(writtenPlan.phases[0].verifyAfter).toEqual([writtenPlan.verification.targeted[0].run]);
  });

  it('rejects targeted verification commands that cd outside the selected repo', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);

    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
        verification: {
          targeted: [
            {
              id: 'wrong-repo-test',
              run: 'cd repo-b && yarn test',
              policy: 'enforced',
            },
          ],
        },
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(writeFileSpy).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain(
      'must not change directories outside the selected repository',
    );

    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('rejects enforced verification referencing a nonexistent package.json script', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);

    const repoDir = createManagedTempDir('plan-infra');
    const repoPath = path.join(repoDir, 'repo-a');
    fs.mkdirSync(repoPath, { recursive: true });
    fs.writeFileSync(path.join(repoPath, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }));

    const { resolveRepoBasePath } = require('../agents/utils');
    (resolveRepoBasePath as jest.Mock).mockImplementation((repo?: string) =>
      repo ? path.join(repoDir, repo) : repoDir,
    );

    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: path.join(repoDir, '.wf', 'repo-a', 'jira', 'PROJ-1.md'),
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
        verification: {
          targeted: [
            {
              id: 'nonexistent-script',
              run: 'yarn test:integration -- --bail',
              policy: 'enforced',
            },
          ],
        },
      },
    } as any);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain(
      'does not exist in package.json',
    );

    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it.each([
    ['pnpm run test:manual test-auth-redirect'],
    ['bun run test:manual test-auth-redirect'],
  ])('allows enforced verification referencing an existing script through %s', async run => {
    const { command, fetchStageService, planStageService } = await buildCommand();

    const repoDir = createManagedTempDir('plan-infra');
    const repoPath = path.join(repoDir, 'repo-a');
    fs.mkdirSync(repoPath, { recursive: true });
    fs.writeFileSync(
      path.join(repoPath, 'package.json'),
      JSON.stringify({ scripts: { test: 'jest', 'test:manual': 'ts-node run-manual-test.ts' } }),
    );

    const { resolveRepoBasePath } = require('../agents/utils');
    (resolveRepoBasePath as jest.Mock).mockImplementation((repo?: string) =>
      repo ? path.join(repoDir, repo) : repoDir,
    );

    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: path.join(repoDir, '.wf', 'repo-a', 'jira', 'PROJ-1.md'),
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: path.join(repoDir, '.wf', 'repo-a', 'jira', 'PROJ-1.md'),
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
        verification: {
          targeted: [
            {
              id: 'existing-script',
              run,
              policy: 'enforced',
            },
          ],
        },
      },
    } as any);

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    // Validation passed — the plan was written (script exists in package.json)
    expect(writeFileSpy).toHaveBeenCalled();

    writeFileSpy.mockRestore();
  });

  it('deletes sibling standard plans before writing a new ticket plan', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
      },
    } as any);

    jest.spyOn(require('fs'), 'existsSync').mockImplementation((input: string) => {
      const filePath = String(input);
      return (
        filePath.endsWith('PROJ-1.md')
        || filePath.endsWith('PROJ-1-plan-feature.json')
        || filePath.endsWith('PROJ-1-plan-investigate.md')
      );
    });
    const unlinkSyncSpy = jest.spyOn(require('fs'), 'unlinkSync').mockImplementation(() => {});
    jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(unlinkSyncSpy).toHaveBeenCalledWith(
      path.join(getWfHomeDir(), 'repo-a', 'jira', 'PROJ-1-plan-feature.json'),
    );
    expect(unlinkSyncSpy).toHaveBeenCalledWith(
      path.join(getWfHomeDir(), 'repo-a', 'jira', 'PROJ-1-plan-investigate.md'),
    );
  });

  it('passes onProgress to generatePlan when not silent', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
      },
    } as any);
    jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'] });

    expect(planStageService.generatePlan).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ onProgress: expect.any(Function) }),
    );
  });

  it('passes undefined onProgress to generatePlan when silent', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-1',
      content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
      path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix login',
        estimatedComplexity: 'medium',
        steps: [{ description: 'Inspect auth' }],
        affectedFiles: ['repo-a/src/auth.ts'],
        affectedRepositories: ['repo-a'],
      },
    } as any);
    jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'], silent: true });

    expect(planStageService.generatePlan).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ onProgress: undefined }),
    );
  });

  describe.each([
    ['prints', false, true],
    ['does not print', true, false],
  ])('plan correlation report when %s', (_label, silent, expectPrinted) => {
    it(`${expectPrinted ? 'reports' : 'omits'} correlated prior plans under silent=${silent}`, async () => {
      const { command, fetchStageService, planStageService, presenter } = await buildCommand();
      fetchStageService.fetchArtifact.mockResolvedValue({
        ticketKey: 'PROJ-1',
        content: '# PROJ-1: Fix login\n\n## Description\n\nRestore auth flow',
        path: '/tmp/.wf/repo-a/jira/PROJ-1.md',
      });
      planStageService.generatePlan.mockResolvedValue({
        plan: {
          action: 'fix', summary: 'Fix login', estimatedComplexity: 'medium', steps: [{ description: 'Inspect auth' }],
          affectedFiles: ['repo-a/src/auth.ts'], affectedRepositories: ['repo-a'],
        },
      } as any);
      jest.spyOn(priorPlansModule, 'detectPriorPlans').mockReturnValue({ plans: [], repoName: 'repo-a' });
      jest.spyOn(priorPlansModule, 'correlatePlans').mockReturnValue({
        repoName: 'repo-a',
        matches: [{
          summary: 'S', filename: '2026-07-01-abc12345-fix-plan.json', action: 'fix', overlapScore: 0.34,
          sharedKeywords: [], matchSource: 'keyword', sourceSnippets: [],
        }],
      });
      jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

      await command.run([], { action: 'fix', ticketKey: 'PROJ-1', repos: ['repo-a'], silent });

      const progressLines = (presenter.progress as jest.Mock).mock.calls.map(([line]) => line);
      expect(progressLines.includes('Correlated prior plans (repo-a):')).toBe(expectPrinted);
      expect(progressLines.includes(
        '  - 2026-07-01-abc12345-fix-plan.json [fix] overlap 0.34 / 1 (file paths and symbols)'
      )).toBe(expectPrinted);
    });
  });

  it('produces deterministic hash for same custom source across runs', async () => {
    const { command } = await buildCommand();
    const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;
    const artifactPath = path.join(getWfHomeDir(), 'consumer-app', 'foo.md');
    const existsSyncSpy = jest.spyOn(require('fs'), 'existsSync').mockImplementation((input: string) => {
      return String(input) === artifactPath;
    });
    const statSyncSpy = jest.spyOn(require('fs'), 'statSync').mockReturnValue({ size: 512 });

    await command.run([], { action: 'fix', customPlan: 'foo.md', dryRun: true });
    const firstFilename = path.basename(dryRunPreview.previewFileWrite.mock.calls[0][0].filePath);

    dryRunPreview.previewFileWrite.mockClear();

    await command.run([], { action: 'fix', customPlan: 'foo.md', dryRun: true });
    const secondFilename = path.basename(dryRunPreview.previewFileWrite.mock.calls[0][0].filePath);

    expect(firstFilename).toBe(secondFilename);
    expect(firstFilename).toContain(hashPlanArtifactSources(['foo']));

    existsSyncSpy.mockRestore();
    statSyncSpy.mockRestore();
  });

  it('accepts --ticket-key and passes it through to fetch and plan stages', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-99',
      content: '# PROJ-99\n\nDescription',
      path: '/tmp/.wf/repo-a/jira/PROJ-99.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-99',
      content: '# PROJ-99\n\nDescription',
      path: '/tmp/.wf/repo-a/jira/PROJ-99.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Fix',
        estimatedComplexity: 'low',
        steps: [{ description: 'Step 1' }],
        affectedFiles: ['repo-a/src/a.ts'],
        affectedRepositories: ['repo-a'],
      },
    } as any);
    jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-99', repos: ['repo-a'] });

    expect(fetchStageService.fetchArtifact).toHaveBeenCalledWith('PROJ-99', expect.anything());
  });

  it('rejects empty input when neither --ticket-key nor --custom-plan is provided', async () => {
    const { command } = await buildCommand();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await command.run([], { action: 'fix' });

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain('--ticket-key');

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('calls planStageService.enrichPlanWithDirectoryConfigs after validateGeneratedPlan', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-TEST',
      content: '# PROJ-TEST: Test\n\n## Description\n\nTest enrichment',
      path: '/tmp/.wf/repo-a/jira/PROJ-TEST.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-TEST',
      content: '# PROJ-TEST: Test\n\n## Description\n\nTest enrichment',
      path: '/tmp/.wf/repo-a/jira/PROJ-TEST.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix',
        summary: 'Test',
        estimatedComplexity: 'low',
        steps: [{ description: 'Test' }],
        affectedFiles: ['repo-a/src/test.ts'],
        affectedRepositories: ['repo-a'],
      },
      sessionId: undefined,
    });

    const writeFileSpy = jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    cwdSpy.mockReturnValue(mockCwd);

    await command.run([], {
      ticketKey: 'PROJ-TEST',
      action: 'fix',
      repos: ['repo-a'],
    });

    expect(planStageService.enrichPlanWithDirectoryConfigs).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'fix',
        summary: 'Test',
      }),
      expect.any(String),
    );

    writeFileSpy.mockRestore();
  });

  it('writes Figma links returned by resolvePostParseFigmaLinks into the manifest when content has no inline links', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const { resolvePostParseFigmaLinks } = jest.requireMock('../common/utils/extract-figma-links');
    const { writePlanArtifactManifest } = jest.requireMock('../common/utils/plan-artifact');
    (resolvePostParseFigmaLinks as jest.Mock).mockResolvedValueOnce(['https://figma.com/design/abc123/Card']);

    const ticketContent = '# PROJ-600: Style the button';
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-600', content: ticketContent, path: '/tmp/.wf/repo-a/jira/PROJ-600.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-600', content: ticketContent, path: '/tmp/.wf/repo-a/jira/PROJ-600.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix', summary: 'Style the button', estimatedComplexity: 'low',
        steps: [{ description: 'Update styles' }], affectedFiles: ['repo-a/src/Button.vue'],
        affectedRepositories: ['repo-a'],
      },
    } as any);
    jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-600', repos: ['repo-a'], figma: true });

    expect(planStageService.generatePlan).toHaveBeenCalledWith(
      ticketContent,
      expect.objectContaining({ figmaLinks: [] }),
    );
    expect(writePlanArtifactManifest).toHaveBeenCalledWith(
      expect.objectContaining({ figmaLinks: ['https://figma.com/design/abc123/Card'] }),
    );
  });

  it('skips Figma link extraction when neither --figma nor stages.plan.figma is set', async () => {
    const { command, fetchStageService, planStageService } = await buildCommand();
    const { resolvePostParseFigmaLinks } = jest.requireMock('../common/utils/extract-figma-links');
    (resolvePostParseFigmaLinks as jest.Mock).mockClear();
    const { writePlanArtifactManifest } = jest.requireMock('../common/utils/plan-artifact');

    const ticketContent = '# PROJ-700: Style the button\n\nSee https://figma.com/design/abc123/Card for the frame.';
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-700', content: ticketContent, path: '/tmp/.wf/repo-a/jira/PROJ-700.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-700', content: ticketContent, path: '/tmp/.wf/repo-a/jira/PROJ-700.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix', summary: 'Style the button', estimatedComplexity: 'low',
        steps: [{ description: 'Update styles' }], affectedFiles: ['repo-a/src/Button.vue'],
        affectedRepositories: ['repo-a'],
      },
    } as any);
    jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-700', repos: ['repo-a'] });

    expect(resolvePostParseFigmaLinks).not.toHaveBeenCalled();
    expect(planStageService.generatePlan).toHaveBeenCalledWith(
      ticketContent,
      expect.objectContaining({ figmaLinks: [] }),
    );
    expect(writePlanArtifactManifest).toHaveBeenCalledWith(
      expect.objectContaining({ figmaLinks: undefined }),
    );
  });

  it('extracts Figma links when stages.plan.figma is true in config and --figma is not passed', async () => {
    const module = await Test.createTestingModule({
      providers: [
        { provide: PromptService, useValue: mockPromptService },
        IssuePlanCommand,
        { provide: AiService, useValue: { getProviderDisplayName: jest.fn().mockReturnValue('OpenAI'), getProviderEndpoint: jest.fn().mockReturnValue('/chat/completions') } },
        { provide: IssueTrackerService, useValue: {} },
        { provide: FetchStageService, useValue: { fetchArtifact: jest.fn(), loadArtifact: jest.fn() } },
        { provide: PlanStageService, useValue: { generatePlan: jest.fn(), enrichPlanWithDirectoryConfigs: jest.fn() } },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: string) => {
              if (key === 'tracker') return 'jira';
              if (key === 'stages.plan.figma') return true;
              return defaultValue;
            }),
          },
        },
        {
          provide: LoggerService,
          useValue: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), success: jest.fn() },
        },
        {
          provide: CliPresenter,
          useValue: {
            stageHeader: jest.fn(), separator: jest.fn(), progress: jest.fn(),
            outcome: jest.fn(), detail: jest.fn(), summaryBlock: jest.fn(),
            note: jest.fn(), commandHeader: jest.fn(), printValue: jest.fn(),
          },
        },
        {
          provide: DryRunPreviewService,
          useValue: {
            showHeader: jest.fn(), showSummary: jest.fn(), showValidationResult: jest.fn(),
            previewApiCall: jest.fn(), previewFileRead: jest.fn(), previewFileWrite: jest.fn(),
          },
        },
      ],
    }).compile();
    const command = module.get(IssuePlanCommand);
    const fetchStageService = module.get<jest.Mocked<FetchStageService>>(FetchStageService);
    const planStageService = module.get<jest.Mocked<PlanStageService>>(PlanStageService);
    const { writePlanArtifactManifest } = jest.requireMock('../common/utils/plan-artifact');

    const ticketContent = '# PROJ-800: Style the card\n\nSee https://figma.com/design/abc123/Card for the frame.';
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-800', content: ticketContent, path: '/tmp/.wf/repo-a/jira/PROJ-800.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-800', content: ticketContent, path: '/tmp/.wf/repo-a/jira/PROJ-800.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix', summary: 'Style the card', estimatedComplexity: 'low',
        steps: [{ description: 'Match the frame' }], affectedFiles: ['repo-a/src/Card.vue'],
        affectedRepositories: ['repo-a'],
      },
    } as any);
    jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-800', repos: ['repo-a'] });

    expect(planStageService.generatePlan).toHaveBeenCalledWith(
      ticketContent,
      expect.objectContaining({ figmaLinks: ['https://figma.com/design/abc123/Card'] }),
    );
    expect(writePlanArtifactManifest).toHaveBeenCalledWith(
      expect.objectContaining({ figmaLinks: ['https://figma.com/design/abc123/Card'] }),
    );
  });

  it('writes uiDesignScreenshots into plan JSON when --ui-design-screenshots provided', async () => {
    const { resolveUiDesignScreenshots } = jest.requireMock('../common/utils/resolve-ui-design-screenshots');
    resolveUiDesignScreenshots.mockReturnValue(['/abs/design.png']);
    const { command, fetchStageService, planStageService } = await buildCommand();
    const ticketContent = '# PROJ-3: Style the button';
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-3', content: ticketContent, path: '/tmp/.wf/repo-a/jira/PROJ-3.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-3', content: ticketContent, path: '/tmp/.wf/repo-a/jira/PROJ-3.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix', summary: 'Style button', estimatedComplexity: 'low',
        steps: [{ description: 'Update CSS' }], affectedFiles: ['repo-a/src/Button.vue'],
        affectedRepositories: ['repo-a'],
      },
    } as any);
    const writtenContents: string[] = [];
    jest.spyOn(require('fs').promises, 'writeFile').mockImplementation((_p: any, data: any) => {
      writtenContents.push(data as string);
      return Promise.resolve();
    });

    await command.run([], { action: 'fix', ticketKey: 'PROJ-3', repos: ['repo-a'], uiDesignScreenshots: ['design.png'] });

    const written = JSON.parse(writtenContents[0]);
    expect(written.uiDesignScreenshots).toEqual(['/abs/design.png']);
  });

  it('rejects --figma and --ui-design-screenshots together', async () => {
    const { command } = await buildCommand();
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await command.run([], { action: 'fix', ticketKey: 'PROJ-4', repos: ['repo-a'], figma: true, uiDesignScreenshots: ['design.png'] } as any);

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(consoleErrorSpy.mock.calls.map(call => call.join(' ')).join('\n')).toContain('mutually exclusive');

    exitSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  it('calls resolveUiDesignScreenshots with rawFiles=[] when --ui-design-screenshots has no files', async () => {
    const { resolveUiDesignScreenshots } = jest.requireMock('../common/utils/resolve-ui-design-screenshots');
    resolveUiDesignScreenshots.mockReturnValue([]);
    const { command, fetchStageService, planStageService } = await buildCommand();
    const ticketContent = '# PROJ-5: Style the footer';
    fetchStageService.fetchArtifact.mockResolvedValue({
      ticketKey: 'PROJ-5', content: ticketContent, path: '/tmp/.wf/repo-a/jira/PROJ-5.md',
    });
    fetchStageService.loadArtifact.mockReturnValue({
      ticketKey: 'PROJ-5', content: ticketContent, path: '/tmp/.wf/repo-a/jira/PROJ-5.md',
    });
    planStageService.generatePlan.mockResolvedValue({
      plan: {
        action: 'fix', summary: 'Style footer', estimatedComplexity: 'low',
        steps: [{ description: 'Update CSS' }], affectedFiles: ['repo-a/src/Footer.vue'],
        affectedRepositories: ['repo-a'],
      },
    } as any);
    jest.spyOn(require('fs').promises, 'writeFile').mockResolvedValue(undefined);

    await command.run([], { action: 'fix', ticketKey: 'PROJ-5', repos: ['repo-a'], uiDesignScreenshots: [] });

    expect(resolveUiDesignScreenshots).toHaveBeenCalledWith([], expect.any(String), 'PROJ-5');
  });
});

describe('IssuePlanCommand --detect', () => {
  const anchorDir = '/tmp/consumer-app';
  let logSpy: jest.SpyInstance;
  let handleSpy: jest.SpyInstance;
  let conventionsSpy: jest.SpyInstance;
  let testInfraSpy: jest.SpyInstance;
  let packageManagerSpy: jest.SpyInstance;
  let verifySpy: jest.SpyInstance;
  let correlationSpy: jest.SpyInstance;

  const printedLines = (presenter: jest.Mocked<CliPresenter>): string[] =>
    [...(presenter.printValue as jest.Mock).mock.calls, ...(presenter.progress as jest.Mock).mock.calls]
      .map(call => String(call[0]));

  const outputOf = (presenter: jest.Mocked<CliPresenter>): string => printedLines(presenter).join('\n');

  beforeEach(() => {
    (resolveRepoBasePath as jest.Mock).mockImplementation((repo?: string) =>
      repo ? path.join(anchorDir, repo) : anchorDir,
    );
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    handleSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation((() => undefined) as never);
    jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    conventionsSpy = jest.spyOn(conventionsModule, 'detectRepoConventions').mockReturnValue({
      language: 'typescript', packageManager: 'yarn', packageManagerSource: 'lockfile', toolchainWarnings: ['Node 22 vs 24'],
    } as never);
    testInfraSpy = jest.spyOn(testInfraModule, 'detectTestInfra').mockReturnValue({ ecosystems: [], primary: null });
    packageManagerSpy = jest.spyOn(conventionsModule, 'resolvePackageManager').mockReturnValue({
      packageManager: 'yarn',
      source: 'lockfile',
      roots: { gitRoot: anchorDir, projects: [], primary: null },
      project: { dir: anchorDir, ecosystem: 'node', source: 'start-dir' },
    });
    verifySpy = jest.spyOn(verifyModule, 'verifyPackageManager').mockReturnValue({ ok: true, version: '1.22.22' });
    correlationSpy = jest.spyOn(priorPlansModule, 'gatherPlanCorrelation').mockReturnValue({
      priorPlans: { plans: [], repoName: 'consumer-app' },
      planCorrelation: { matches: [], repoName: 'consumer-app' },
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('runs every detector when no kind is given, without a ticket fetch, an AI call or a plan artifact', async () => {
    const { command, fetchStageService, planStageService, presenter } = await buildCommand();

    await command.run([], { detect: true, silent: true } as never);

    expect(conventionsSpy.mock.calls.map(call => call[0])).toContain(anchorDir);
    expect(testInfraSpy.mock.calls.map(call => call[0])).toEqual([anchorDir]);
    expect(correlationSpy.mock.calls.map(call => call[1])).toEqual([anchorDir]);
    expect(verifySpy.mock.calls[0][0]).toEqual({ packageManager: 'yarn', projectRoot: anchorDir });
    for (const heading of ['## prior-plans', '## repo-conventions', '## pm', '## test-infra', '## ui']) {
      expect(outputOf(presenter)).toContain(heading);
    }
    expect(outputOf(presenter)).toContain('ticket text is needed');
    expect(fetchStageService.fetchArtifact).not.toHaveBeenCalled();
    expect(fetchStageService.loadArtifact).not.toHaveBeenCalled();
    expect(planStageService.generatePlan).not.toHaveBeenCalled();
    expect(handleSpy).not.toHaveBeenCalled();
  });

  it('rejects an unknown kind with a ValidationError naming the valid kinds', async () => {
    const { command, presenter } = await buildCommand();

    await command.run([], { detect: ['bogus'], silent: true } as never);

    expect(handleSpy).toHaveBeenCalledTimes(1);
    const error = handleSpy.mock.calls[0][0];
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.message).toBe('Unknown detect kind: bogus. Valid kinds: prior-plans, repo-conventions, pm, test-infra, ui');
    expect(conventionsSpy).not.toHaveBeenCalled();
  });

  it('reports one line saying ticket text is needed for ui without -k or -c', async () => {
    const { command, presenter } = await buildCommand();

    await command.run([], { detect: ['ui'], silent: true } as never);

    expect(outputOf(presenter)).toBe('## ui\nticket text is needed for ui detection; pass -k <key> or -c <plan.md>');
    expect(conventionsSpy).not.toHaveBeenCalled();
  });

  it('reports the matched terms for ui when a custom plan source supplies the ticket text', async () => {
    const { command, presenter } = await buildCommand();
    const sourcePath = path.join(createManagedTempDir('detect-ui'), 'source.md');
    fs.writeFileSync(sourcePath, 'Fix the button spacing on the hero');

    await command.run([], { detect: ['ui'], customPlan: sourcePath, silent: true } as never);

    expect(outputOf(presenter)).toBe('## ui\nUI-relevant. Matched terms: button, spacing, hero');
  });

  it('reports a throwing detector under its kind while the others still print', async () => {
    const { command, presenter } = await buildCommand();
    conventionsSpy.mockImplementation(() => {
      throw new Error('boom');
    });

    await command.run([], { detect: ['repo-conventions', 'test-infra'], format: 'json', silent: true } as never);

    const parsed = JSON.parse(outputOf(presenter));
    expect(parsed.repoConventions).toEqual({ error: 'boom' });
    expect(parsed.testInfra).toEqual({ ecosystems: [], primary: null });
    expect(handleSpy).not.toHaveBeenCalled();
  });

  it('fails with an ExecutionError when every requested kind failed', async () => {
    const { command, presenter } = await buildCommand();
    conventionsSpy.mockImplementation(() => {
      throw new Error('boom');
    });

    await command.run([], { detect: ['repo-conventions'], format: 'json', silent: true } as never);

    expect(handleSpy).toHaveBeenCalledTimes(1);
    expect(handleSpy.mock.calls[0][0].message).toBe('Every requested detector failed');
  });

  it('writes only the requested key to --output as json', async () => {
    const { command, presenter } = await buildCommand();
    const outputPath = path.join(createManagedTempDir('detect-output'), 'pm.json');

    await command.run([], { detect: ['pm'], format: 'json', output: outputPath, silent: true } as never);

    const written = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
    expect(Object.keys(written)).toEqual(['pm']);
    expect(written.pm).toMatchObject({ packageManager: 'yarn', installedVersion: '1.22.22', toolchainWarnings: ['Node 22 vs 24'] });
    expect(printedLines(presenter)).toHaveLength(0);
    expect(packageManagerSpy).toHaveBeenCalled();
  });

  describe('--save and --output destinations', () => {
    let wfHome: string;

    beforeEach(() => {
      wfHome = createManagedTempDir('detect-home');
      withEnv({ WF_HOME: wfHome });
    });

    afterEach(() => {
      restoreEnv();
    });

    const savedFile = (extension: string): string =>
      path.join(wfHome, 'consumer-app', `${new Date().toISOString().slice(0, 10)}-detect.${extension}`);

    it('saves markdown by default under the wf home repo folder and prints only the path when silent', async () => {
      const { command, presenter } = await buildCommand();

      await command.run([], { detect: ['pm'], save: true, silent: true } as never);

      expect(fs.readFileSync(savedFile('md'), 'utf-8')).toContain('## pm');
      expect((presenter.printValue as jest.Mock).mock.calls).toEqual([[savedFile('md')]]);
    });

    it('follows -f for the saved file extension and content', async () => {
      const { command, presenter } = await buildCommand();

      await command.run([], { detect: ['pm'], save: true, format: 'json', silent: true } as never);

      expect(Object.keys(JSON.parse(fs.readFileSync(savedFile('json'), 'utf-8')))).toEqual(['pm']);
      expect(fs.existsSync(savedFile('md'))).toBe(false);
    });

    it('does not print the rendered result to stdout when saving', async () => {
      const { command, presenter } = await buildCommand();

      await command.run([], { detect: ['pm'], save: true } as never);

      expect(outputOf(presenter)).not.toContain('- Package manager:');
      expect(outputOf(presenter)).toContain('Detection saved to:');
    });

    it('rejects --save together with --output before running any detector', async () => {
      const { command, presenter } = await buildCommand();

      await command.run([], { detect: ['pm'], save: true, output: path.join(wfHome, 'x.md'), silent: true } as never);

      expect(handleSpy.mock.calls[0][0]).toBeInstanceOf(ValidationError);
      expect(handleSpy.mock.calls[0][0].message).toBe('--save cannot be used together with --output');
      expect(conventionsSpy).not.toHaveBeenCalled();
      expect(packageManagerSpy).not.toHaveBeenCalled();
    });

    it('rejects --save without --detect', async () => {
      const { command, presenter } = await buildCommand();

      await command.run([], { save: true, action: 'fix', ticketKey: 'PROJ-1', silent: true } as never);

      expect(handleSpy.mock.calls[0][0]).toBeInstanceOf(ValidationError);
      expect(handleSpy.mock.calls[0][0].message).toBe('--save requires --detect');
    });

    it.each([
      ['an empty path', () => '   ', 'non-empty file path'],
      ['a directory', () => wfHome, 'is a directory'],
      ['a path under a file', () => {
        const file = path.join(wfHome, 'plain.txt');
        fs.writeFileSync(file, 'x');
        return path.join(file, 'out.md');
      }, 'is not a directory'],
    ])('throws a ValidationError for --output as %s', async (_label, buildPath, fragment) => {
      const { command, presenter } = await buildCommand();

      await command.run([], { detect: ['pm'], output: buildPath(), silent: true } as never);

      expect(handleSpy).toHaveBeenCalledTimes(1);
      expect(handleSpy.mock.calls[0][0]).toBeInstanceOf(ValidationError);
      expect(handleSpy.mock.calls[0][0].message).toContain(fragment);
      expect(conventionsSpy).not.toHaveBeenCalled();
    });

    it('still honours --output as an explicit override and creates missing parent folders', async () => {
      const { command, presenter } = await buildCommand();
      const target = path.join(wfHome, 'nested', 'deep', 'custom.md');

      await command.run([], { detect: ['pm'], output: target, silent: true } as never);

      expect(fs.readFileSync(target, 'utf-8')).toContain('## pm');
      expect(fs.existsSync(savedFile('md'))).toBe(false);
    });
  });

  it('prints [detect] progress lines unless silent', async () => {
    const { command, presenter } = await buildCommand();

    await command.run([], { detect: ['pm'] } as never);

    expect(printedLines(presenter)).toContain('[detect] pm');
  });

  describe('structured output stays clean without -s', () => {
    let stdoutSpy: jest.SpyInstance;

    beforeEach(() => {
      stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    });

    const capturedStdout = (presenter: jest.Mocked<CliPresenter>): string =>
      [...printedLines(presenter).map(line => [line]), ...stdoutSpy.mock.calls].map(call => String(call[0])).join('\n');

    it('prints parseable json with no header or progress lines', async () => {
      const { command, presenter } = await buildCommand();

      await command.run([], { detect: ['pm'], format: 'json' } as never);

      expect(JSON.parse(capturedStdout(presenter)).pm.packageManager).toBe('yarn');
      expect((presenter.commandHeader as jest.Mock).mock.calls).toHaveLength(0);
    });

    it('prints parseable yaml with no header or progress lines', async () => {
      const { command, presenter } = await buildCommand();

      await command.run([], { detect: ['pm'], format: 'yaml' } as never);

      expect(YAML.parse(capturedStdout(presenter)).pm.packageManager).toBe('yarn');
      expect((presenter.commandHeader as jest.Mock).mock.calls).toHaveLength(0);
    });

    it('keeps the header and progress line for md', async () => {
      const { command, presenter } = await buildCommand();

      await command.run([], { detect: ['pm'], format: 'md' } as never);

      expect((presenter.commandHeader as jest.Mock).mock.calls).toHaveLength(1);
      expect(printedLines(presenter)).toContain('[detect] pm');
    });
  });
});
