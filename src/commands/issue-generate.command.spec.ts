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

jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    existsSync: jest.fn(actual.existsSync),
    readdirSync: jest.fn(actual.readdirSync),
    writeFileSync: jest.fn(actual.writeFileSync),
    promises: {
      ...actual.promises,
      mkdir: jest.fn(actual.promises.mkdir),
      writeFile: jest.fn(actual.promises.writeFile),
    },
  };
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
import { IssueGenerateCommand } from './issue-generate.command';
import { IssueTrackerService } from '../integrations/issue-trackers/issue-tracker.service';
import { FormatConverterService } from '../common/converters/format-converter.service';
import { AiService } from '../integrations/ai/ai.service';
import { StageAgentService } from '../integrations/ai/stage-agent.service';
import { LoggerService } from '../common/logger/logger.service';
import { DryRunPreviewService } from '../common/preview/dry-run-preview.service';
import { SlackService } from '../integrations/slack/slack.service';
import { ErrorHandler } from '../common/utils/error-handler';
import { hashGeneratedTicketSources } from '../common/utils/generated-ticket-artifact';
import { TicketType, UniversalTicket } from '../common/dto/universal-ticket.dto';
import { createTempDir as createManagedTempDir } from '../common/testing/temp-dir';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { getWfHomeDir } from '../common/utils/wf-paths';
import { restoreEnv, withEnv } from '../common/testing/env';
import { PromptService } from '../common/presentation/prompt.service';
import { createMockPromptService, resetMockPromptService } from '../common/testing/prompt-service';

const mockPromptService = createMockPromptService();

const mockCwd = '/tmp/consumer-app';

async function buildCommand(options?: { generateAgentEnabled?: boolean }): Promise<{
  command: IssueGenerateCommand;
  mockAiService: Record<string, jest.Mock>;
  mockStageAgentService: Record<string, jest.Mock>;
}> {
  const mockSlackService = {
    fetchThread: jest.fn(),
    fetchChannelHistory: jest.fn(),
  };
  const mockAiService = {
    getProviderDisplayName: jest.fn().mockReturnValue('OpenAI'),
    getProviderEndpoint: jest.fn().mockReturnValue('/chat/completions'),
    execute: jest.fn().mockResolvedValue({
      content: JSON.stringify({
        title: 'Generated Title',
        type: 'task',
        priority: 'medium',
        description: 'Generated summary',
      }),
    }),
  };
  const mockStageAgentService = {
    isEnabledForStage: jest.fn((stage: string) =>
      stage === 'generate' ? options?.generateAgentEnabled === true : false,
    ),
    generateFromPrompt: jest.fn().mockResolvedValue({
      content: JSON.stringify({
        title: 'Agent Generated Title',
        type: 'task',
        priority: 'medium',
        description: 'Agent generated summary',
      }),
    }),
  };
  const module = await Test.createTestingModule({
    providers: [
      { provide: PromptService, useValue: mockPromptService },
      IssueGenerateCommand,
      { provide: IssueTrackerService, useValue: {} },
      {
        provide: FormatConverterService,
        useValue: {
          detectFormat: jest.fn((filePath: string) => path.extname(filePath).slice(1)),
          getConverter: jest.fn(() => ({
            serialize: jest.fn(ticket =>
              [`# ${ticket.title ?? 'Generated Title'}`, '', ticket.description ?? 'Generated summary'].join('\n'),
            ),
            parse: jest.fn(() => ({
              title: 'Generated Title',
              description: 'Generated summary',
              type: 'task',
              priority: 'medium',
            })),
          })),
        },
      },
      {
        provide: AiService,
        useValue: mockAiService,
      },
      {
        provide: StageAgentService,
        useValue: mockStageAgentService,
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
      { provide: SlackService, useValue: mockSlackService },
    ],
  }).compile();

  return {
    command: module.get(IssueGenerateCommand),
    mockAiService,
    mockStageAgentService,
  };
}

describe('IssueGenerateCommand', () => {
  let cwdSpy: jest.SpyInstance;
  let mkdirSpy: jest.SpyInstance;
  let writeFileSpy: jest.SpyInstance;
  let consoleLogSpy: jest.SpyInstance;
  let originalStdinIsTTY: boolean | undefined;
  let originalStdoutIsTTY: boolean | undefined;

  beforeEach(() => {
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(mockCwd);
    mkdirSpy = jest.spyOn(fs.promises, 'mkdir').mockResolvedValue(undefined);
    writeFileSpy = jest.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    originalStdinIsTTY = process.stdin.isTTY;
    originalStdoutIsTTY = process.stdout.isTTY;
    (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockReset();
    (fs.readdirSync as jest.MockedFunction<typeof fs.readdirSync>).mockReset();
    (fs.writeFileSync as jest.MockedFunction<typeof fs.writeFileSync>).mockReset();
    (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(
      jest.requireActual('fs').existsSync,
    );
    (fs.readdirSync as jest.MockedFunction<typeof fs.readdirSync>).mockImplementation(() => []);
    (fs.writeFileSync as jest.MockedFunction<typeof fs.writeFileSync>).mockImplementation(
      jest.requireActual('fs').writeFileSync,
    );
  });

  afterEach(() => {
    resetMockPromptService(mockPromptService);
    cwdSpy.mockRestore();
    mkdirSpy.mockRestore();
    writeFileSpy.mockRestore();
    consoleLogSpy.mockRestore();
    Object.defineProperty(process.stdin, 'isTTY', {
      value: originalStdinIsTTY,
      configurable: true,
    });
    Object.defineProperty(process.stdout, 'isTTY', {
      value: originalStdoutIsTTY,
      configurable: true,
    });
    jest.restoreAllMocks();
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

  describe('literal newline escapes in generated descriptions', () => {
    const buildTicket = (description: string) =>
      Object.assign(new UniversalTicket(), { title: 'Title', type: TicketType.TASK, description });

    it('turns literal backslash-n escapes into line breaks when the description has no real line breaks', async () => {
      const { command } = await buildCommand();
      const ticket = buildTicket('## Description\\n### Summary\\nText\\n- item');

      (command as any).normalizeTicketTextFields(ticket);

      expect(ticket.description).toBe('## Description\n### Summary\nText\n- item');
    });

    it('keeps literal backslash-n escapes when the description already has real line breaks', async () => {
      const { command } = await buildCommand();
      const description = '### Summary\n```ts\nconsole.log("a\\nb");\n```';
      const ticket = buildTicket(description);

      (command as any).normalizeTicketTextFields(ticket);

      expect(ticket.description).toBe(description);
    });
  });

  describe('AI stage routing', () => {
    it('uses the generate stage override when synthesizing ticket content', async () => {
      const { command } = await buildCommand();
      const aiService = (command as any).aiService as jest.Mocked<AiService>;

      await (command as any).synthesizeWithAI([
        {
          type: 'file',
          source: './notes.md',
          content: 'Short notes that require synthesis',
        },
      ]);

      expect(aiService.execute).toHaveBeenCalledWith(
        expect.objectContaining({
          stage: 'generate',
          maxTokens: 4096,
        }),
      );
    });

    it('uses the stage agent service when generate agent mode is enabled', async () => {
      const { command, mockAiService, mockStageAgentService } = await buildCommand({
        generateAgentEnabled: true,
      });

      await (command as any).synthesizeWithAI([
        {
          type: 'file',
          source: './notes.md',
          content: 'Short notes that require synthesis',
        },
        {
          type: 'file',
          source: './more-notes.md',
          content: 'Another source to avoid the single-source bypass',
        },
      ]);

      expect(mockStageAgentService.generateFromPrompt).toHaveBeenCalledTimes(1);
      expect(mockAiService.execute).not.toHaveBeenCalled();
    });

    it('synthesizes and parses a generated ticket for short inputs that require AI collation', async () => {
      const { command, mockAiService, mockStageAgentService } = await buildCommand();

      const ticket = await (command as any).synthesizeWithAI([
        {
          type: 'file',
          source: './notes.md',
          content: 'Short notes that require synthesis',
        },
        {
          type: 'file',
          source: './constraints.md',
          content: 'A second short source keeps the AI synthesis path active',
        },
      ]);

      expect(mockStageAgentService.generateFromPrompt).not.toHaveBeenCalled();
      expect(mockAiService.execute).toHaveBeenCalledWith(
        expect.objectContaining({
          stage: 'generate',
          maxTokens: 4096,
        }),
      );
      expect(ticket).toEqual(
        expect.objectContaining({
          title: 'Generated Title',
          description: 'Generated summary',
          type: 'task',
          priority: 'medium',
        }),
      );
    });

    it('instructs the model to render every required ticket template section', async () => {
      const { command } = await buildCommand();

      const prompt = (command as any).buildSynthesisPrompt([
        {
          type: 'file',
          source: './notes.md',
          content: 'Short notes that require synthesis',
        },
      ]);

      const requiredSections = [
        '### Summary',
        '#### Technical Details',
        '### Acceptance Criteria',
        '### Risks & Assumptions',
        '#### Out of Scope',
      ];
      for (const section of requiredSections) {
        expect(prompt).toContain(section);
      }
    });

    it('instructs the model to use fenced code blocks and hyphen bullets only', async () => {
      const { command } = await buildCommand();

      const prompt = (command as any).buildSynthesisPrompt([
        {
          type: 'file',
          source: './notes.md',
          content: 'Short notes that require synthesis',
        },
      ]);

      expect(prompt).toContain(
        'Use fenced Markdown code blocks (```lang) for code samples within the description string; never use Jira wiki {code} syntax.',
      );
      expect(prompt).toContain('Use `- ` for every unordered bullet item within the description string; never use `* ` bullets.');
    });

    it('instructs the model to follow formal writing conventions in the prompt', async () => {
      const { command } = await buildCommand();

      const prompt = (command as any).buildSynthesisPrompt([
        {
          type: 'file',
          source: './notes.md',
          content: 'Short notes that require synthesis',
        },
      ]);

      expect(prompt).toContain('Write in formal British English throughout.');
      expect(prompt).toContain(
        'Do not use contractions (e.g., write "do not" instead of "don\'t", "cannot" instead of "can\'t").',
      );
      expect(prompt).toContain(
        'Use the active voice (e.g., "The system validates input" instead of "Input is validated by the system").',
      );
      expect(prompt).toContain(
        'Do not use informal or colloquial language (e.g., avoid "basically", "just", "a lot of", "pretty much").',
      );
      expect(prompt).toContain('Use third-person perspective only (e.g., do not use "you", "we", "our").');
      expect(prompt).toContain(
        'Use British English spelling (e.g., "behaviour", "colour", "organisation", "serialise").',
      );
      expect(prompt).toContain(
        'Be concise: prefer short, direct sentences; remove filler words, redundant qualifiers, and unnecessary preamble.',
      );
    });

    it('includes repo conventions section when context is provided', async () => {
      const { command } = await buildCommand();
      const mockContext = {
        conventions: {
          language: 'typescript',
          linter: { tool: 'eslint', keyRules: { semi: true } },
          typescript: {
            strict: true,
            module: 'commonjs',
            target: 'ES2021',
            paths: {},
          },
          go: null,
          python: null,
          terraform: null,
          folderStructure: ['agents', 'commands'],
          namingPattern: 'kebab-case',
          nestjsDetected: true,
          importStyle: 'commonjs',
          keyDependencies: ['@nestjs/core'],
          errorHandlingPaths: [],
          gitHooks: [],
        },
        priorPlans: {
          repoName: 'test-repo',
          plans: [
            {
              title: 'Fix pricing timeout',
              summary: 'Fix pricing timeout',
              filename: '2026-07-01-abc123-fix-plan.json',
              keywords: ['PricingService'],
              steps: ['Inspect PricingService'],
              action: 'fix',
              estimatedComplexity: 'medium',
              ticketKey: 'PROJ-123',
            },
          ],
        },
      };

      const prompt = (command as any).buildSynthesisPrompt(
        [{ type: 'file', source: './notes.md', content: 'Test content' }],
        mockContext,
      );

      expect(prompt).toContain('Repository conventions (test-repo):');
      expect(prompt).toContain('Language: typescript');
      expect(prompt).toContain('Linter: eslint');
      expect(prompt).toContain('Related prior plans (test-repo):');
    });

    it('omits repo context sections when no context provided', async () => {
      const { command } = await buildCommand();

      const prompt = (command as any).buildSynthesisPrompt([
        { type: 'file', source: './notes.md', content: 'Test content' },
      ]);

      expect(prompt).not.toContain('Repository conventions');
      expect(prompt).not.toContain('Related prior tickets');
      expect(prompt).not.toContain('Related prior plans');
    });
  });

  describe('parseRepos', () => {
    it('returns trimmed repo values from variadic option input', async () => {
      const { command } = await buildCommand();

      expect(command.parseRepos([' repo-a ', 'workspace/repo-b', ''] as any)).toEqual(['repo-a', 'workspace/repo-b']);
    });
  });

  describe('local structured file fallback', () => {
    it('returns a ticket source when a local structured file parses as a ticket', async () => {
      const { command } = await buildCommand();
      const formatConverterService = (command as any).formatConverterService as FormatConverterService;
      const tempSourcePath = path.join(os.tmpdir(), 'wf-ticket-source.md');
      const ticket = {
        title: 'Imported ticket',
        description: 'Ticket body',
        type: 'task',
        priority: 'medium',
      };

      fs.writeFileSync(tempSourcePath, '# Imported ticket', 'utf-8');
      jest.spyOn(formatConverterService, 'detectFormat').mockReturnValueOnce('md');
      jest.spyOn(formatConverterService, 'getConverter').mockReturnValueOnce({
        parse: jest.fn(() => ticket),
        serialize: jest.fn(),
      } as any);

      try {
        await expect((command as any).fetchFromFile(tempSourcePath)).resolves.toEqual(
          expect.objectContaining({
            type: 'ticket',
            source: tempSourcePath,
            content: '# Imported ticket',
            ticket,
          }),
        );
      } finally {
        fs.unlinkSync(tempSourcePath);
      }
    });

    it.each(['.md', '.json', '.yaml', '.yml'])(
      'returns a file source when a local %s file is not recognized as ticket-formatted content',
      async extension => {
        const { command } = await buildCommand();
        const formatConverterService = (command as any).formatConverterService as FormatConverterService;
        const tempSourcePath = path.join(os.tmpdir(), `wf-non-ticket-source${extension}`);

        fs.writeFileSync(tempSourcePath, 'plain project notes', 'utf-8');
        jest.spyOn(formatConverterService, 'detectFormat').mockReturnValueOnce(extension.slice(1) as any);
        jest.spyOn(formatConverterService, 'getConverter').mockReturnValueOnce({
          parse: jest.fn(() => {
            throw new Error('not ticket-formatted');
          }),
          serialize: jest.fn(),
        } as any);

        try {
          await expect((command as any).fetchFromFile(tempSourcePath)).resolves.toEqual(
            expect.objectContaining({
              type: 'file',
              source: tempSourcePath,
              content: 'plain project notes',
            }),
          );
        } finally {
          fs.unlinkSync(tempSourcePath);
        }
      },
    );

    it('still processes local file sources in dry-run mode', async () => {
      const { command } = await buildCommand();
      const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;
      const tempSourcePath = path.join(os.tmpdir(), 'wf-dry-run-source.md');

      fs.writeFileSync(tempSourcePath, 'plain project notes', 'utf-8');
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input =>
        jest.requireActual('fs').existsSync(String(input)),
      );

      try {
        await command.run([tempSourcePath], {
          dryRun: true,
        } as any);
      } finally {
        fs.unlinkSync(tempSourcePath);
      }

      expect(dryRunPreview.previewFileRead).toHaveBeenCalledWith(
        expect.objectContaining({
          filePath: tempSourcePath,
          exists: true,
        }),
      );
      expect(dryRunPreview.previewApiCall).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'POST',
          endpoint: '/chat/completions',
        }),
      );
    });
  });

  it('stores saved generated artifacts under the cwd namespace by default', async () => {
    const { command } = await buildCommand();
    const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;

    await command.run(['ABC-123'], { save: true, dryRun: true });

    const preview = dryRunPreview.previewFileWrite.mock.calls[0][0];
    expect(path.dirname(preview.filePath)).toBe(path.join(getWfHomeDir(), 'consumer-app', 'jira'));
    expect(path.basename(preview.filePath)).toMatch(/^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}-ticket-description\.md$/);
  });

  it('stores saved generated artifacts under the targeted repo namespace when --repos is provided', async () => {
    const { command } = await buildCommand();
    const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;

    await command.run(['ABC-123'], {
      save: true,
      repos: ['repo-a'],
      dryRun: true,
    });

    const preview = dryRunPreview.previewFileWrite.mock.calls[0][0];
    expect(path.dirname(preview.filePath)).toBe(path.join(getWfHomeDir(), 'repo-a', 'jira'));
  });

  it('passes a repeated repo to the dry-run preview once', async () => {
    const { command } = await buildCommand();
    const previewSpy = jest.spyOn(command as any, 'previewGenerateDryRun').mockResolvedValue(undefined);

    await command.run(['ABC-123'], { repos: ['repo-a', 'repo-a'], dryRun: true });

    expect(previewSpy).toHaveBeenCalledTimes(1);
    expect(previewSpy.mock.calls[0][1]).toEqual(expect.objectContaining({ repos: ['repo-a'] }));
  });

  it('passes a repeated repo to generation once', async () => {
    const { command } = await buildCommand();
    const generateSpy = jest.spyOn(command as any, 'executeGenerate').mockResolvedValue(undefined);

    await command.run(['ABC-123'], { repos: ['repo-a', 'repo-a'] });

    expect(generateSpy).toHaveBeenCalledTimes(1);
    expect(generateSpy.mock.calls[0][1]).toEqual(expect.objectContaining({ repos: ['repo-a'] }));
  });

  describe('repos directory resolution', () => {
    const reposDirRepo = path.join('/srv/checkouts', 'repo');

    beforeEach(() => {
      withEnv({ WF_REPOS_DIR: '/srv/checkouts' });
    });

    afterEach(() => {
      restoreEnv();
    });

    it('resolves a repo that exists only under WF_REPOS_DIR', async () => {
      const { command } = await buildCommand();
      const mockExistsSync = fs.existsSync as jest.MockedFunction<typeof fs.existsSync>;
      mockExistsSync.mockImplementation(input => String(input) === reposDirRepo);

      const resolved = (command as any).resolveRepos(['repo']);

      expect(resolved).toEqual([{ input: 'repo', basePath: reposDirRepo }]);
      expect(mockExistsSync.mock.calls.map(call => String(call[0]))).toContain(reposDirRepo);
    });

    it('resolves a workspace/repo token through its second segment', async () => {
      const { command } = await buildCommand();
      const mockExistsSync = fs.existsSync as jest.MockedFunction<typeof fs.existsSync>;
      mockExistsSync.mockImplementation(input => String(input) === reposDirRepo);

      const resolved = (command as any).resolveRepos(['workspace/repo']);

      expect(resolved).toEqual([{ input: 'workspace/repo', basePath: reposDirRepo }]);
    });

    it('warns with the repos-directory wording when a repo cannot be resolved', async () => {
      const { command } = await buildCommand();
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockReturnValue(false);

      const resolved = (command as any).resolveRepos(['missing-repo']);

      expect(resolved).toEqual([]);
      expect(consoleLogSpy).toHaveBeenCalledTimes(1);
      expect(consoleLogSpy.mock.calls[0][0]).toBe(
        "⚠ Repository 'missing-repo' not found as a path, sibling directory, or under any repos directory."
      );
    });
  });

  describe('repo-aware local source resolution', () => {
    it('resolves a filename-only source to the repo-scoped artifact directory', async () => {
      const { command } = await buildCommand();
      const repoName = 'repo';
      const repoBasePath = path.join('/tmp/consumer-app', repoName);
      const sourceName = 'dummy-feature.md';
      const expectedSourcePath = path.join(getWfHomeDir(), repoName, sourceName);

      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input => {
        const filePath = String(input);
        return (
          filePath === repoBasePath
          || filePath === path.join(repoBasePath, sourceName)
          || filePath === expectedSourcePath
        );
      });

      const resolvedSources = await (command as any).resolveSourceInputs(sourceName, [repoName], false);

      expect(resolvedSources).toEqual([expectedSourcePath]);
    });

    it('prefers repo matches over cwd when --repos is provided', async () => {
      const { command } = await buildCommand();
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input => {
        const filePath = String(input);
        return (
          filePath === path.join('/tmp/consumer-app', 'repo-a')
          || filePath === 'src/spec.md'
          || filePath === path.join('/tmp/consumer-app/repo-a', 'src/spec.md')
        );
      });

      const resolvedSources = await (command as any).resolveSourceInputs('src/spec.md', ['repo-a'], false);

      expect(resolvedSources).toEqual([path.join('/tmp/consumer-app/repo-a', 'src/spec.md')]);
    });

    it('allows selecting multiple repo matches for synthesis in interactive mode', async () => {
      const { command } = await buildCommand();
      const promptMock = mockPromptService.checkbox;
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input => {
        const filePath = String(input);
        return (
          filePath === path.join('/tmp/consumer-app', 'repo-a')
          || filePath === path.join('/tmp/consumer-app', 'repo-b')
          || filePath === path.join('/tmp/consumer-app/repo-a', 'src/spec.md')
          || filePath === path.join('/tmp/consumer-app/repo-b', 'src/spec.md')
        );
      });

      promptMock.mockResolvedValueOnce([
        path.join('/tmp/consumer-app/repo-a', 'src/spec.md'),
        path.join('/tmp/consumer-app/repo-b', 'src/spec.md'),
      ]);
      Object.defineProperty(process.stdin, 'isTTY', {
        value: true,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'isTTY', {
        value: true,
        configurable: true,
      });

      const resolvedSources = await (command as any).resolveSourceInputs('src/spec.md', ['repo-a', 'repo-b'], false);

      expect(resolvedSources).toEqual([
        path.join('/tmp/consumer-app/repo-a', 'src/spec.md'),
        path.join('/tmp/consumer-app/repo-b', 'src/spec.md'),
      ]);
      expect(promptMock).toHaveBeenCalledTimes(1);
      expect(promptMock.mock.calls[0][0].message).toBe('Select matching files for src/spec.md:');
      expect(promptMock.mock.calls[0][0].choices.map(choice => choice.value)).toEqual([
        path.join('/tmp/consumer-app/repo-a', 'src/spec.md'),
        path.join('/tmp/consumer-app/repo-b', 'src/spec.md'),
      ]);
    });

    it('fails in silent mode when a relative source matches multiple repos', async () => {
      const { command } = await buildCommand();
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input => {
        const filePath = String(input);
        return (
          filePath === path.join('/tmp/consumer-app', 'repo-a')
          || filePath === path.join('/tmp/consumer-app', 'repo-b')
          || filePath === path.join('/tmp/consumer-app/repo-a', 'src/spec.md')
          || filePath === path.join('/tmp/consumer-app/repo-b', 'src/spec.md')
        );
      });

      await expect((command as any).resolveSourceInputs('src/spec.md', ['repo-a', 'repo-b'], true)).rejects.toThrow(
        'matches multiple repositories',
      );
    });

    it('does not treat ~/.wf artifacts as local source files', async () => {
      const { command } = await buildCommand();
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input => {
        const filePath = String(input);
        return filePath === path.join(getWfHomeDir(), 'src/spec.md');
      });

      await expect((command as any).fetchSource('src/spec.md')).rejects.toThrow('Unknown source type');
    });

    it('warns when a repo identifier cannot be resolved', async () => {
      const { command } = await buildCommand();
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input => {
        const filePath = String(input);
        return (
          filePath === path.join('/tmp/consumer-app', 'repo-a')
          || filePath === path.join('/tmp/consumer-app/repo-a', 'src/spec.md')
        );
      });

      const resolvedSources = await (command as any).resolveSourceInputs(
        'src/spec.md',
        ['missing-repo', 'repo-a'],
        false,
      );

      expect(resolvedSources).toEqual([path.join('/tmp/consumer-app/repo-a', 'src/spec.md')]);
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Repository \'missing-repo\''));
    });
  });

  describe('cwd-inferred artifact resolution', () => {
    it('resolves a bare filename to the artifact dir inferred from cwd', async () => {
      const { command } = await buildCommand();
      const cwdBasename = path.basename(process.cwd());
      const source = 'plan.md';
      const expectedPath = path.join(getWfHomeDir(), cwdBasename, source);

      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(
        input => String(input) === expectedPath,
      );

      const resolvedSources = await (command as any).resolveSourceInputs(source, undefined, false);

      expect(resolvedSources).toEqual([expectedPath]);
    });

    it('returns empty when the file exists in neither the artifact dir nor anywhere else', async () => {
      const { command } = await buildCommand();

      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockReturnValue(false);

      const resolvedSources = await (command as any).resolveSourceInputs('missing.md', undefined, false);

      expect(resolvedSources).toEqual([]);
    });

    it('prefers --repos resolution over cwd-inferred artifact fallback', async () => {
      const { command } = await buildCommand();
      const repoName = 'repo';
      const repoBasePath = path.join('/tmp/consumer-app', repoName);
      const source = 'spec.md';
      const repoArtifactPath = path.join(getWfHomeDir(), repoName, source);

      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input => {
        const filePath = String(input);
        return filePath === repoBasePath || filePath === repoArtifactPath;
      });

      const resolvedSources = await (command as any).resolveSourceInputs(source, [repoName], false);

      expect(resolvedSources).toEqual([repoArtifactPath]);
    });

    it('does not attempt artifact fallback for absolute paths that do not exist', async () => {
      const { command } = await buildCommand();

      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockReturnValue(false);

      const resolvedSources = await (command as any).resolveSourceInputs('/abs/path/plan.md', undefined, false);

      expect(resolvedSources).toEqual([]);
    });

    it('resolves a subdirectory-qualified source under the artifact dir', async () => {
      const { command } = await buildCommand();
      const cwdBasename = path.basename(process.cwd());
      const source = 'src/plan.md';
      const expectedPath = path.join(getWfHomeDir(), cwdBasename, source);

      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(
        input => String(input) === expectedPath,
      );

      const resolvedSources = await (command as any).resolveSourceInputs(source, undefined, false);

      expect(resolvedSources).toEqual([expectedPath]);
    });

    it('normalizes ./ prefix and resolves the same as a bare filename', async () => {
      const { command } = await buildCommand();
      const cwdBasename = path.basename(process.cwd());
      const expectedPath = path.join(getWfHomeDir(), cwdBasename, 'plan.md');

      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(
        input => String(input) === expectedPath,
      );

      const resolvedSources = await (command as any).resolveSourceInputs('./plan.md', undefined, false);

      expect(resolvedSources).toEqual([expectedPath]);
    });

    it('resolves a deeply nested source path under the artifact dir', async () => {
      const { command } = await buildCommand();
      const cwdBasename = path.basename(process.cwd());
      const source = 'path/to/some/deeply/nested/dir/spec.md';
      const expectedPath = path.join(getWfHomeDir(), cwdBasename, source);

      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(
        input => String(input) === expectedPath,
      );

      const resolvedSources = await (command as any).resolveSourceInputs(source, undefined, false);

      expect(resolvedSources).toEqual([expectedPath]);
    });
  });

  describe('unresolved local source diagnostics', () => {
    it('explains that unresolved artifact filenames require --repos', async () => {
      const { command } = await buildCommand();
      const errorHandlerSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation((() => {
        throw new Error('handled');
      }) as any);

      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockReturnValue(false);

      await expect(command.run(['2026-04-05-broadened-ai-config-docs-cleanup-plan.md'])).rejects.toThrow('handled');

      expect(errorHandlerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('2026-04-05-broadened-ai-config-docs-cleanup-plan.md'),
        }),
      );
      expect(errorHandlerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('--repos'),
        }),
      );

      errorHandlerSpy.mockRestore();
    });

    it('does not preview AI synthesis in dry-run mode when no source resolves', async () => {
      const { command } = await buildCommand();
      const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;
      const errorHandlerSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation((() => {
        throw new Error('handled');
      }) as any);

      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockReturnValue(false);

      await expect(
        command.run(['2026-04-05-broadened-ai-config-docs-cleanup-plan.md'], {
          dryRun: true,
        }),
      ).rejects.toThrow('handled');

      expect(dryRunPreview.previewApiCall).not.toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'POST',
          endpoint: '/chat/completions',
        }),
      );
      expect(errorHandlerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('--repos'),
        }),
      );

      errorHandlerSpy.mockRestore();
    });
  });

  describe('multi-repo save targets', () => {
    it('prompts for save targets only after synthesis succeeds', async () => {
      const { command } = await buildCommand();
      const aiService = (command as any).aiService as jest.Mocked<AiService>;
      const saveTicketLocallySpy = jest
        .spyOn(command as any, 'saveTicketLocally')
        .mockResolvedValue('/tmp/generated.md');
      const promptMock = mockPromptService.checkbox;
      const tempSourcePath = path.join(os.tmpdir(), 'wf-issue-generate-save.md');

      fs.writeFileSync(tempSourcePath, 'Short source content', 'utf-8');
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input => {
        const filePath = String(input);
        return (
          jest.requireActual('fs').existsSync(filePath)
          || filePath === path.join('/tmp/consumer-app', 'repo-a')
          || filePath === path.join('/tmp/consumer-app', 'repo-b')
        );
      });

      promptMock.mockResolvedValueOnce(['repo-a']);
      Object.defineProperty(process.stdin, 'isTTY', {
        value: true,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'isTTY', {
        value: true,
        configurable: true,
      });

      try {
        await command.run([tempSourcePath], {
          save: true,
          repos: ['repo-a', 'repo-b'],
        });
      } finally {
        fs.unlinkSync(tempSourcePath);
      }

      expect(aiService.execute).toHaveBeenCalled();
      expect(promptMock).toHaveBeenCalledTimes(1);
      const { validate } = promptMock.mock.calls[0][0];
      expect(validate?.([])).toBe('Select at least one repository to save the generated artifact.');
      expect(validate?.(['repo-a'])).toBe(true);
      expect(saveTicketLocallySpy).toHaveBeenCalledTimes(1);
      expect(saveTicketLocallySpy).toHaveBeenCalledWith(expect.anything(), 'jira', 'md', [tempSourcePath], 'repo-a');
    });

    it('fails in silent mode when --save targets multiple repos', async () => {
      const { command } = await buildCommand();
      const errorHandlerSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation((() => {
        throw new Error('handled');
      }) as any);
      const tempSourcePath = path.join(os.tmpdir(), 'wf-issue-generate-silent-save.md');

      fs.writeFileSync(tempSourcePath, 'Short source content', 'utf-8');
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input => {
        const filePath = String(input);
        return (
          jest.requireActual('fs').existsSync(filePath)
          || filePath === path.join('/tmp/consumer-app', 'repo-a')
          || filePath === path.join('/tmp/consumer-app', 'repo-b')
        );
      });

      try {
        await expect(
          command.run([tempSourcePath], {
            save: true,
            repos: ['repo-a', 'repo-b'],
            silent: true,
          } as any),
        ).rejects.toThrow('handled');
      } finally {
        fs.unlinkSync(tempSourcePath);
      }

      expect(errorHandlerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('multiple repositories'),
        }),
      );

      errorHandlerSpy.mockRestore();
    });
  });

  it('saves the readable artifact stem and a reversible source manifest', async () => {
    const { command } = await buildCommand();
    const ticket = {
      title: 'Generated Title',
      description: 'Generated summary',
      type: 'task',
      priority: 'medium',
    } as any;

    (fs.readdirSync as jest.MockedFunction<typeof fs.readdirSync>).mockReturnValue([]);

    const savedPath = await (command as any).saveTicketLocally(ticket, 'jira', 'md', [
      'https://example.com/spec',
      './notes.md',
    ]);

    expect(path.basename(savedPath)).toMatch(/^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}-ticket-description\.md$/);

    const artifactWrite = writeFileSpy.mock.calls.find(
      ([filePath]) => String(filePath).endsWith('ticket-description.md') && !String(filePath).endsWith('.sources.json'),
    );
    const manifestWrite = writeFileSpy.mock.calls.find(([filePath]) => String(filePath).endsWith('.sources.json'));

    expect(artifactWrite).toBeDefined();
    expect(manifestWrite).toBeDefined();

    const manifest = JSON.parse(String(manifestWrite?.[1]));
    expect(manifest.sources).toEqual(['https://example.com/spec', './notes.md']);
    expect(manifest.hash).toBe(hashGeneratedTicketSources(['https://example.com/spec', './notes.md']));
  });

  describe('formal writing conventions enforcement', () => {
    it('expands contractions in synthesised AI output before writing generated stdout content', async () => {
      const { command, mockAiService } = await buildCommand();
      const formatConverterService = (command as any).formatConverterService as jest.Mocked<FormatConverterService>;
      const outputLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const tempSourcePath = path.join(os.tmpdir(), 'wf-issue-generate-contraction-source.md');

      mockAiService.execute.mockResolvedValueOnce({
        content: JSON.stringify({
          title: "Generated Title That Don't Work",
          type: 'task',
          priority: 'medium',
          description: "It's a summary that can't be used as-is and shouldn't stay.",
        }),
      });
      jest.spyOn(formatConverterService, 'getConverter').mockImplementation((() => {
        return {
          parse: jest.fn(),
          serialize: jest.fn(ticket => [`# ${ticket.title}`, '', ticket.description].join('\n')),
        } as any;
      }) as any);

      fs.writeFileSync(tempSourcePath, 'Short source content', 'utf-8');

      try {
        await command.run([tempSourcePath], { format: 'md' });
      } finally {
        fs.unlinkSync(tempSourcePath);
      }

      const serializedOutput = outputLogSpy.mock.calls
        .flat()
        .map(value => String(value))
        .find(value => value.includes('# Generated Title'));

      expect(serializedOutput).toBeDefined();
      expect(serializedOutput).toContain('Generated Title That Do not Work');
      expect(serializedOutput).toContain('It is a summary that cannot be used');
      expect(serializedOutput).not.toMatch(/don't|can't|shouldn't|it's/i);
    });

    it('expands contractions in single-source imported tickets before writing --output files', async () => {
      const { command, mockAiService } = await buildCommand();
      const formatConverterService = (command as any).formatConverterService as jest.Mocked<FormatConverterService>;
      const outputDir = createManagedTempDir('generated-output');
      const outputPath = path.join(outputDir, 'wf-generated-output.md');
      const tempSourcePath = path.join(outputDir, 'wf-imported-ticket-source.md');

      jest.spyOn(mockAiService, 'execute').mockResolvedValue({
        content: JSON.stringify({
          title: "Imported ticket that don't comply",
          type: 'task',
          priority: 'medium',
          description: "Imported description that can't be used and it's not formal.",
        }),
      });
      jest.spyOn(formatConverterService, 'getConverter').mockImplementation((() => {
        return {
          parse: jest.fn(() => ({
            title: 'Imported ticket title',
            description: 'Imported description',
            type: 'task',
            priority: 'medium',
          })),
          serialize: jest.fn(ticket => [`# ${ticket.title}`, '', ticket.description].join('\n')),
        } as any;
      }) as any);

      fs.writeFileSync(tempSourcePath, '# Imported ticket', 'utf-8');

      try {
        await command.run([tempSourcePath], {
          format: 'md',
          output: outputPath,
        });
      } finally {
        fs.unlinkSync(tempSourcePath);
      }

      const outputWrite = (fs.writeFileSync as jest.MockedFunction<typeof fs.writeFileSync>).mock.calls.find(
        ([filePath]) => String(filePath) === outputPath,
      );

      expect(outputWrite).toBeDefined();
      expect(String(outputWrite?.[1])).toContain('Imported ticket that do not comply');
      expect(String(outputWrite?.[1])).toContain('Imported description that cannot be used');
      expect(String(outputWrite?.[1])).not.toMatch(/don't|can't|it's/i);
    });

    it('expands contractions in saved generated artifacts before persisting them', async () => {
      const { command } = await buildCommand();
      const formatConverterService = (command as any).formatConverterService as jest.Mocked<FormatConverterService>;
      const ticket = {
        title: 'Generated Title That Don\'t Comply',
        description: 'It\'s a summary that can\'t stay informal',
        type: 'task',
        priority: 'medium',
      } as any;

      (fs.readdirSync as jest.MockedFunction<typeof fs.readdirSync>).mockReturnValue([]);
      jest.spyOn(formatConverterService, 'getConverter').mockImplementation(((format: string) => {
        if (format === 'md') {
          return {
            parse: jest.fn(),
            serialize: jest.fn(currentTicket => [`# ${currentTicket.title}`, '', currentTicket.description].join('\n')),
          } as any;
        }

        return {
          parse: jest.fn(),
          serialize: jest.fn(),
        } as any;
      }) as any);

      await (command as any).saveTicketLocally(ticket, 'jira', 'md', ['https://example.com/spec']);

      const artifactWrite = writeFileSpy.mock.calls.find(
        ([filePath]) =>
          String(filePath).endsWith('ticket-description.md') && !String(filePath).endsWith('.sources.json'),
      );

      expect(artifactWrite).toBeDefined();
      expect(String(artifactWrite?.[1])).toContain('Generated Title That Do not Comply');
      expect(String(artifactWrite?.[1])).toContain('It is a summary that cannot stay informal');
      expect(String(artifactWrite?.[1])).not.toMatch(/don't|can't|it's/i);
    });
  });

  describe('Slack source handling', () => {
    it('formats bare Slack archive URLs as chronological conversation artifacts with thread-style filenames', async () => {
      const { command } = await buildCommand();
      const slackService = (command as any).slackService as jest.Mocked<SlackService>;

      slackService.fetchChannelHistory.mockResolvedValue({
        channelId: 'C0123456789',
        messages: [
          {
            ts: '1712345678.123456',
            user: 'U456',
            text: 'Latest follow-up',
          },
          {
            ts: '1712345600.000001',
            user: 'U123',
            text: 'Initial MPDM context',
          },
        ],
      } as any);

      const result = await (command as any).fetchSource('https://example.slack.com/archives/C0123456789');

      expect(slackService.fetchChannelHistory).toHaveBeenCalledWith('C0123456789', 50);
      expect(result).toEqual(
        expect.objectContaining({
          type: 'slack',
          source: 'https://example.slack.com/archives/C0123456789',
          content: [
            '[1712345600.000001] U123: Initial MPDM context',
            '[1712345678.123456] U456: Latest follow-up',
          ].join('\n'),
        }),
      );
      expect(writeFileSpy).toHaveBeenCalledWith(
        path.join(getWfHomeDir(), 'consumer-app', 'slack', 'slack-thread-C0123456789-1712345600-000001.md'),
        ['[1712345600.000001] U123: Initial MPDM context', '[1712345678.123456] U456: Latest follow-up'].join('\n'),
        'utf-8',
      );
    });

    it('keeps Slack thread permalinks on the existing thread fetch path', async () => {
      const { command } = await buildCommand();
      const slackService = (command as any).slackService as jest.Mocked<SlackService>;

      slackService.fetchThread.mockResolvedValue({
        channelId: 'C0123456789',
        threadTs: '1712345678.123456',
        messages: [
          {
            ts: '1712345678.123456',
            user: 'U123',
            text: 'Existing thread flow',
          },
        ],
      });

      await (command as any).fetchSource('https://example.slack.com/archives/C0123456789/p1712345678123456');

      expect(slackService.fetchThread).toHaveBeenCalledWith('C0123456789', '1712345678.123456');
      expect(slackService.fetchChannelHistory).not.toHaveBeenCalled();
    });

    it('routes Slack thread permalinks with query params to the existing thread fetch path', async () => {
      const { command } = await buildCommand();
      const slackService = (command as any).slackService as jest.Mocked<SlackService>;

      slackService.fetchThread.mockResolvedValue({
        channelId: 'C0123456789',
        threadTs: '1700000000.000000',
        messages: [
          {
            ts: '1700000000.000000',
            user: 'U123',
            text: 'Thread permalink with query params',
          },
        ],
      });

      await (command as any).fetchSource(
        'https://example.slack.com/archives/C0123456789/p1700000000000000?thread_ts=1700000000.000000&cid=C0123456789',
      );

      expect(slackService.fetchThread).toHaveBeenCalledWith('C0123456789', '1700000000.000000');
      expect(slackService.fetchChannelHistory).not.toHaveBeenCalled();
    });

    it('shows Slack history API preview for bare Slack channel archive URLs in dry-run mode', async () => {
      const { command } = await buildCommand();
      const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;

      await command.run(['https://example.slack.com/archives/C0123456789'], {
        dryRun: true,
      });

      expect(dryRunPreview.previewApiCall).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: 'https://slack.com/api/conversations.history',
          platform: 'Slack',
        }),
      );
      expect(dryRunPreview.previewFileWrite).toHaveBeenCalledWith(
        expect.objectContaining({
          filePath: path.join(
            getWfHomeDir(), 'consumer-app',
            'slack',
            'slack-thread-C0123456789-<oldest-message-ts>.md',
          ),
          format: 'md',
        }),
      );
    });

    it('shows Slack thread API preview for Slack thread permalinks with query params in dry-run mode', async () => {
      const { command } = await buildCommand();
      const dryRunPreview = (command as any).dryRunPreview as jest.Mocked<DryRunPreviewService>;

      await command.run(
        [
          'https://example.slack.com/archives/C0123456789/p1700000000000000?thread_ts=1700000000.000000&cid=C0123456789',
        ],
        {
          dryRun: true,
        },
      );

      expect(dryRunPreview.previewApiCall).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: 'https://slack.com/api/conversations.replies',
          platform: 'Slack',
        }),
      );
      expect(dryRunPreview.previewApiCall).not.toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint:
            'https://example.slack.com/archives/C0123456789/p1700000000000000?thread_ts=1700000000.000000&cid=C0123456789',
          platform: 'Web',
        }),
      );
      expect(dryRunPreview.previewFileWrite).toHaveBeenCalledWith(
        expect.objectContaining({
          filePath: path.join(
            getWfHomeDir(), 'consumer-app',
            'slack',
            'slack-thread-C0123456789-1700000000-000000.md',
          ),
          format: 'md',
        }),
      );
    });

    it('stops instead of synthesizing an empty ticket when all Slack sources fail', async () => {
      const { command } = await buildCommand();
      const slackService = (command as any).slackService as jest.Mocked<SlackService>;
      const aiService = (command as any).aiService as jest.Mocked<AiService>;
      const errorHandlerSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation((() => {
        throw new Error('handled');
      }) as any);

      slackService.fetchChannelHistory.mockRejectedValue(new Error('Slack channel C0123456789 not found'));

      await expect(command.run(['https://example.slack.com/archives/C0123456789'])).rejects.toThrow('handled');

      expect(aiService.execute).not.toHaveBeenCalled();

      errorHandlerSpy.mockRestore();
    });
  });

  describe('disambiguation prompt separation', () => {
    const setupMultiRepoMatch = () => {
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input => {
        const filePath = String(input);
        return (
          filePath === path.join('/tmp/consumer-app', 'repo-a')
          || filePath === path.join('/tmp/consumer-app', 'repo-b')
          || filePath === path.join('/tmp/consumer-app/repo-a', 'src/spec.md')
          || filePath === path.join('/tmp/consumer-app/repo-b', 'src/spec.md')
        );
      });
    };

    it('prompts interactively for multi-repo disambiguation when TTY and not silent', async () => {
      const { command } = await buildCommand();
      const promptMock = mockPromptService.checkbox;
      setupMultiRepoMatch();
      promptMock.mockResolvedValueOnce([path.join('/tmp/consumer-app/repo-a', 'src/spec.md')]);
      Object.defineProperty(process.stdin, 'isTTY', {
        value: true,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'isTTY', {
        value: true,
        configurable: true,
      });

      await (command as any).resolveRepoRelativeSources('src/spec.md', ['repo-a', 'repo-b'], false);

      expect(promptMock).toHaveBeenCalledTimes(1);
      expect(promptMock.mock.calls[0][0].message).toBe('Select matching files for src/spec.md:');
    });

    it('fails with a non-TTY error when no TTY is available', async () => {
      const { command } = await buildCommand();
      setupMultiRepoMatch();
      Object.defineProperty(process.stdin, 'isTTY', {
        value: false,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'isTTY', {
        value: false,
        configurable: true,
      });

      await expect(
        (command as any).resolveRepoRelativeSources('src/spec.md', ['repo-a', 'repo-b'], false),
      ).rejects.toThrow('interactive terminal');
    });

    it('fails with a silent-mode error when --silent is active', async () => {
      const { command } = await buildCommand();
      setupMultiRepoMatch();
      Object.defineProperty(process.stdin, 'isTTY', {
        value: true,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'isTTY', {
        value: true,
        configurable: true,
      });

      await expect(
        (command as any).resolveRepoRelativeSources('src/spec.md', ['repo-a', 'repo-b'], true),
      ).rejects.toThrow('silent mode');
    });
  });

  describe('interactive clarification prompts', () => {
    let promptMock: typeof mockPromptService.input;

    beforeEach(() => {
      promptMock = mockPromptService.input;
      promptMock.mockReset();
    });

    it('prompts user to clarify AI-identified ambiguities when not silent', async () => {
      const { command, mockAiService } = await buildCommand();
      Object.defineProperty(process.stdin, 'isTTY', {
        value: true,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'isTTY', {
        value: true,
        configurable: true,
      });

      const mockQuestions = ['What is the target platform?', 'Is SSO required?'];

      // First AI call: clarification
      mockAiService.execute.mockResolvedValueOnce({
        content: JSON.stringify(mockQuestions),
      });
      // Second AI call: synthesis
      mockAiService.execute.mockResolvedValueOnce({
        content: JSON.stringify({
          title: 'Clarified Title',
          type: 'task',
          priority: 'medium',
          description: 'Clarified summary',
        }),
      });

      promptMock.mockResolvedValueOnce('Web only').mockResolvedValueOnce('No');

      const tempSourcePath = path.join(os.tmpdir(), 'wf-clarify-test.md');
      fs.writeFileSync(tempSourcePath, 'Some requirements content', 'utf-8');
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input =>
        jest.requireActual('fs').existsSync(String(input)),
      );

      try {
        await command.run([tempSourcePath]);
      } finally {
        fs.unlinkSync(tempSourcePath);
      }

      expect(promptMock).toHaveBeenCalledTimes(2);
      expect(promptMock).toHaveBeenCalledWith(expect.objectContaining({ message: 'What is the target platform?' }));
      // Clarification prompt should instruct AI to skip already-acknowledged issues
      const clarificationCall = mockAiService.execute.mock.calls[0];
      expect(clarificationCall[0].prompt).toContain('Do NOT raise issues that the sources already acknowledge');
      // Synthesis call should include user clarifications in its prompt
      const synthesisCall = mockAiService.execute.mock.calls[1];
      expect(synthesisCall[0].prompt).toContain('user-clarifications');
      expect(synthesisCall[0].prompt).toContain('Web only');
    });

    it('skips clarification when AI identifies no ambiguities', async () => {
      const { command, mockAiService } = await buildCommand();
      Object.defineProperty(process.stdin, 'isTTY', {
        value: true,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'isTTY', {
        value: true,
        configurable: true,
      });

      // First AI call: clarification returns empty
      mockAiService.execute.mockResolvedValueOnce({
        content: '[]',
      });
      // Second AI call: synthesis
      mockAiService.execute.mockResolvedValueOnce({
        content: JSON.stringify({
          title: 'Title',
          type: 'task',
          priority: 'medium',
          description: 'Summary',
        }),
      });

      const tempSourcePath = path.join(os.tmpdir(), 'wf-no-clarify-test.md');
      fs.writeFileSync(tempSourcePath, 'Some requirements content', 'utf-8');
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input =>
        jest.requireActual('fs').existsSync(String(input)),
      );

      try {
        await command.run([tempSourcePath]);
      } finally {
        fs.unlinkSync(tempSourcePath);
      }

      expect(promptMock).not.toHaveBeenCalled();
    });

    it('skips clarification in silent mode', async () => {
      const { command, mockAiService } = await buildCommand();
      Object.defineProperty(process.stdin, 'isTTY', {
        value: true,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'isTTY', {
        value: true,
        configurable: true,
      });

      const tempSourcePath = path.join(os.tmpdir(), 'wf-silent-test.md');
      fs.writeFileSync(tempSourcePath, 'Some requirements content', 'utf-8');
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input =>
        jest.requireActual('fs').existsSync(String(input)),
      );

      try {
        await command.run([tempSourcePath], { silent: true });
      } finally {
        fs.unlinkSync(tempSourcePath);
      }

      // Only the synthesis call should fire, not a clarification call
      expect(mockAiService.execute).toHaveBeenCalledTimes(1);
      expect(promptMock).not.toHaveBeenCalled();
    });

    it('skips clarification in non-TTY sessions', async () => {
      const { command, mockAiService } = await buildCommand();
      Object.defineProperty(process.stdin, 'isTTY', {
        value: false,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'isTTY', {
        value: false,
        configurable: true,
      });

      const tempSourcePath = path.join(os.tmpdir(), 'wf-notty-test.md');
      fs.writeFileSync(tempSourcePath, 'Some requirements content', 'utf-8');
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input =>
        jest.requireActual('fs').existsSync(String(input)),
      );

      try {
        await command.run([tempSourcePath]);
      } finally {
        fs.unlinkSync(tempSourcePath);
      }

      // Only synthesis call, no clarification
      expect(mockAiService.execute).toHaveBeenCalledTimes(1);
      expect(promptMock).not.toHaveBeenCalled();
    });

    it('propagates empty clarification responses instead of silently treating them as []', async () => {
      const { command, mockAiService } = await buildCommand();
      const errorHandlerSpy = jest.spyOn(ErrorHandler, 'handle').mockImplementation((() => {
        throw new Error('handled');
      }) as any);
      Object.defineProperty(process.stdin, 'isTTY', {
        value: true,
        configurable: true,
      });
      Object.defineProperty(process.stdout, 'isTTY', {
        value: true,
        configurable: true,
      });

      mockAiService.execute.mockResolvedValueOnce({
        content: '',
        provider: 'openai',
        model: 'gpt-5.4',
      });

      const tempSourcePath = path.join(os.tmpdir(), 'wf-empty-clarify-test.md');
      fs.writeFileSync(tempSourcePath, 'Some requirements content', 'utf-8');
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input =>
        jest.requireActual('fs').existsSync(String(input)),
      );

      try {
        await expect(command.run([tempSourcePath])).rejects.toThrow('handled');
      } finally {
        fs.unlinkSync(tempSourcePath);
      }

      expect(errorHandlerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'AI provider returned an empty clarification response',
          details: expect.objectContaining({
            provider: 'openai',
            model: 'gpt-5.4',
          }),
        }),
      );

      errorHandlerSpy.mockRestore();
    });
  });

  describe('silent mode output', () => {
    beforeEach(() => {
      resetMockPromptService(mockPromptService);
    });

    it('prints only the saved file path when --save --silent', async () => {
      const { command } = await buildCommand();

      const tempSourcePath = path.join(os.tmpdir(), 'wf-save-silent-test.md');
      fs.writeFileSync(tempSourcePath, 'Some requirements content', 'utf-8');
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input =>
        jest.requireActual('fs').existsSync(String(input)),
      );

      try {
        await command.run([tempSourcePath], { silent: true, save: true });
      } finally {
        fs.unlinkSync(tempSourcePath);
      }

      const logCalls = consoleLogSpy.mock.calls.map((args: unknown[]) => args[0]);
      expect(logCalls).toHaveLength(1);
      expect(logCalls[0]).toMatch(/\.wf.*jira.*ticket-description\.md$/);
    });

    it('prints only the output path when --output --silent', async () => {
      const { command } = await buildCommand();

      const tempSourcePath = path.join(os.tmpdir(), 'wf-output-silent-test.md');
      const outputPath = path.join(os.tmpdir(), 'wf-output-silent-out.md');
      fs.writeFileSync(tempSourcePath, 'Some requirements content', 'utf-8');
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input =>
        jest.requireActual('fs').existsSync(String(input)),
      );
      (fs.writeFileSync as jest.MockedFunction<typeof fs.writeFileSync>).mockImplementation(() => {});

      try {
        await command.run([tempSourcePath], {
          silent: true,
          output: outputPath,
        });
      } finally {
        fs.unlinkSync(tempSourcePath);
      }

      const logCalls = consoleLogSpy.mock.calls.map((args: unknown[]) => args[0]);
      expect(logCalls).toHaveLength(1);
      expect(logCalls[0]).toBe(outputPath);
    });

    it('prints only raw ticket content when --silent without --save or --output', async () => {
      const { command } = await buildCommand();

      const tempSourcePath = path.join(os.tmpdir(), 'wf-raw-silent-test.md');
      fs.writeFileSync(tempSourcePath, 'Some requirements content', 'utf-8');
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input =>
        jest.requireActual('fs').existsSync(String(input)),
      );

      try {
        await command.run([tempSourcePath], { silent: true });
      } finally {
        fs.unlinkSync(tempSourcePath);
      }

      const logCalls = consoleLogSpy.mock.calls.map((args: unknown[]) => args[0]);
      expect(logCalls).toHaveLength(1);
      expect(logCalls[0]).toContain('Generated Title');
    });

    it('suppresses progress and tip messages in silent mode', async () => {
      const { command } = await buildCommand();

      const tempSourcePath = path.join(os.tmpdir(), 'wf-suppress-silent-test.md');
      fs.writeFileSync(tempSourcePath, 'Some requirements content', 'utf-8');
      (fs.existsSync as jest.MockedFunction<typeof fs.existsSync>).mockImplementation(input =>
        jest.requireActual('fs').existsSync(String(input)),
      );

      try {
        await command.run([tempSourcePath], { silent: true });
      } finally {
        fs.unlinkSync(tempSourcePath);
      }

      const allOutput = consoleLogSpy.mock.calls.map((args: unknown[]) => String(args[0])).join('\n');
      expect(allOutput).not.toContain('Fetching:');
      expect(allOutput).not.toContain('Using AI to synthesize');
      expect(allOutput).not.toContain('Tip:');
      expect(allOutput).not.toContain('Generating Ticket');
    });
  });

  describe('onProgress threading', () => {
    it('passes onProgress to generateFromPrompt when agent mode is enabled and not silent', async () => {
      const { command, mockStageAgentService } = await buildCommand({
        generateAgentEnabled: true,
      });

      await (command as any).synthesizeWithAI(
        [
          { type: 'file', source: './a.md', content: 'Source A' },
          { type: 'file', source: './b.md', content: 'Source B' },
        ],
        false,
        undefined,
        jest.fn(),
      );

      expect(mockStageAgentService.generateFromPrompt).toHaveBeenCalledWith(
        expect.any(String), expect.any(Function), undefined
      );
    });

    it('passes undefined onProgress to generateFromPrompt when silent', async () => {
      const { command, mockStageAgentService } = await buildCommand({
        generateAgentEnabled: true,
      });

      await (command as any).synthesizeWithAI(
        [
          { type: 'file', source: './a.md', content: 'Source A' },
          { type: 'file', source: './b.md', content: 'Source B' },
        ],
        true,
        undefined,
        undefined,
      );

      expect(mockStageAgentService.generateFromPrompt).toHaveBeenCalledWith(expect.any(String), undefined, undefined);
    });
  });

  describe('synthesizeWithAI always invokes AI', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('calls AI even for a single source with a long description', async () => {
      const { command, mockAiService } = await buildCommand();

      const sources = [
        {
          type: 'tracker',
          source: 'PROJ-3371',
          content: 'Title\n\n' + 'A '.repeat(200),
          ticket: {
            title: 'Existing ticket title',
            description: 'A '.repeat(200),
            type: 'bug',
            priority: 'high',
          },
        },
      ];

      await (command as any).synthesizeWithAI(sources, true, undefined, undefined);

      expect(mockAiService.execute).toHaveBeenCalled();
    });

    it('throws when AI returns valid JSON with an empty description', async () => {
      const { command, mockAiService } = await buildCommand();
      jest.spyOn(mockAiService, 'execute').mockResolvedValue({
        content: JSON.stringify({ title: 'T', type: 'task', priority: 'medium', description: '' }),
      });

      await expect(
        (command as any).synthesizeWithAI([{ type: 'file', source: 's', content: 'c' }], true)
      ).rejects.toThrow();
    });

    it('throws when AI returns markdown instead of JSON', async () => {
      const { command, mockAiService } = await buildCommand();
      jest.spyOn(mockAiService, 'execute').mockResolvedValue({
        content: '# Not JSON\n\n## Description\n\nSome body',
      });

      await expect(
        (command as any).synthesizeWithAI([{ type: 'file', source: 's', content: 'c' }], true)
      ).rejects.toThrow();
    });
  });

  describe('contraction gate ordering', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('persists the artifact before throwing the contraction gate error', async () => {
      const { command } = await buildCommand();
      const formatConverterService = (command as any).formatConverterService as jest.Mocked<FormatConverterService>;
      const ticket = {
        title: 'Generated Title',
        type: 'task',
        priority: 'medium',
        description: 'Generated summary',
      } as any;

      (fs.readdirSync as jest.MockedFunction<typeof fs.readdirSync>).mockReturnValue([]);
      jest.spyOn(formatConverterService, 'getConverter').mockImplementation(((format: string) => {
        return {
          parse: jest.fn(),
          serialize: jest.fn(() => "# Title\n\nIt's not working"),
        } as any;
      }) as any);

      await expect(
        (command as any).saveTicketLocally(ticket, 'jira', 'md', ['https://example.com'])
      ).rejects.toThrow();

      const artifactWrite = writeFileSpy.mock.calls.find(
        ([filePath]) => String(filePath).endsWith('.md') && !String(filePath).endsWith('.sources.json')
      );
      expect(artifactWrite).toBeDefined();
    });
  });

  describe('safeCall observability', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('logs WARN when the callback throws', async () => {
      const { command } = await buildCommand();
      const mockAppendToLogFile = jest.spyOn(
        require('../common/logger/log-file-writer'),
        'appendToLogFile'
      ).mockImplementation(() => {});

      const result = (command as any).safeCall(() => {
        throw new Error('boom');
      });

      expect(result).toBeUndefined();
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'WARN',
        expect.stringContaining('boom'),
        'generate'
      );
    });
  });

  describe('identifyClarifications parse warning', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('logs WARN when the AI returns a non-JSON clarification response', async () => {
      const { command, mockAiService } = await buildCommand();
      jest.spyOn(mockAiService, 'execute').mockResolvedValueOnce({ content: 'Not a JSON array' });
      const mockAppendToLogFile = jest.spyOn(
        require('../common/logger/log-file-writer'),
        'appendToLogFile'
      ).mockImplementation(() => {});

      await (command as any).identifyClarifications([{ type: 'file', source: 's', content: 'c' }]);

      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'WARN',
        expect.stringContaining('identifyClarifications'),
        'generate'
      );
    });
  });

  describe('parseTrackerSource', () => {
    it('parses a configured baseUrl browse URL', async () => {
      const { command } = await buildCommand();
      const configService = (command as any).configService as ConfigService;
      jest.spyOn(configService, 'get').mockImplementation((key: string) => {
        if (key === 'atlassian.baseUrl') return 'https://example.atlassian.net';
        if (key === 'tracker') return 'jira';
        return undefined;
      });

      const result = (command as any).parseTrackerSource('https://example.atlassian.net/browse/PROJ-3371');
      expect(result).toEqual({ ticketKey: 'PROJ-3371' });
    });

    it('parses a well-known atlassian.net browse URL without config', async () => {
      const { command } = await buildCommand();
      const configService = (command as any).configService as ConfigService;
      jest.spyOn(configService, 'get').mockImplementation((key: string) => {
        if (key === 'atlassian.baseUrl') return undefined;
        if (key === 'tracker') return 'jira';
        return undefined;
      });

      const result = (command as any).parseTrackerSource('https://other-org.atlassian.net/browse/PROJ-42');
      expect(result).toEqual({ ticketKey: 'PROJ-42' });
    });

    it('handles trailing slash', async () => {
      const { command } = await buildCommand();

      const result = (command as any).parseTrackerSource('https://example.atlassian.net/browse/PROJ-3371/');
      expect(result).toEqual({ ticketKey: 'PROJ-3371' });
    });

    it('ignores query params and hash fragments', async () => {
      const { command } = await buildCommand();

      const result = (command as any).parseTrackerSource(
        'https://example.atlassian.net/browse/PROJ-3371?focusedId=123#comment-123',
      );
      expect(result).toEqual({ ticketKey: 'PROJ-3371' });
    });

    it('returns null for Confluence URLs', async () => {
      const { command } = await buildCommand();

      const result = (command as any).parseTrackerSource('https://example.atlassian.net/wiki/spaces/DEV/pages/123');
      expect(result).toBeNull();
    });

    it('returns null for Jira board URLs', async () => {
      const { command } = await buildCommand();

      const result = (command as any).parseTrackerSource(
        'https://example.atlassian.net/jira/software/projects/PROJ/boards/1',
      );
      expect(result).toBeNull();
    });

    it('returns an owner/repo#N key for GitHub issue URLs', async () => {
      const { command } = await buildCommand();

      const result = (command as any).parseTrackerSource('https://github.com/org/repo/issues/42');
      expect(result).toEqual({ ticketKey: 'org/repo#42', tracker: 'github' });
    });

    it('returns null for GitHub URLs that are not issues', async () => {
      const { command } = await buildCommand();

      const result = (command as any).parseTrackerSource('https://github.com/org/repo/pull/42');
      expect(result).toBeNull();
    });

    it('returns null for unrelated non-Atlassian URLs', async () => {
      const { command } = await buildCommand();

      const result = (command as any).parseTrackerSource('https://example.com/org/repo/issues/42');
      expect(result).toBeNull();
    });

    it.each(['org/repo#42', 'my-org/my.repo#7'])('accepts %s as a ticket key source', async key => {
      const { command } = await buildCommand();

      expect((command as any).isTicketKeySource(key)).toBe(true);
    });

    it.each([
      ['42', undefined, 'github'],
      ['42', 'github', 'github'],
      ['42', 'bitbucket', 'bitbucket'],
      ['42', 'jira', 'jira'],
      ['org/repo#42', 'bitbucket', 'github'],
      ['PROJ-1', 'jira', 'jira'],
    ])('resolves the source %s with tracker %s to %s', async (source, tracker, expected) => {
      const { command } = await buildCommand();

      expect((command as any).resolveKeyTracker(source, tracker)).toBe(expected);
    });

    it('rejects a bare issue number when github.defaultRepo is unset', async () => {
      const { command } = await buildCommand();

      expect((command as any).isTicketKeySource('42')).toBe(false);
    });

    it('returns null for bare ticket keys', async () => {
      const { command } = await buildCommand();

      const result = (command as any).parseTrackerSource('PROJ-3371');
      expect(result).toBeNull();
    });

    it('returns null for self-hosted Jira without config', async () => {
      const { command } = await buildCommand();
      const configService = (command as any).configService as ConfigService;
      jest.spyOn(configService, 'get').mockImplementation((key: string) => {
        if (key === 'atlassian.baseUrl') return undefined;
        if (key === 'tracker') return 'jira';
        return undefined;
      });

      const result = (command as any).parseTrackerSource('https://jira.mycompany.com/browse/PROJ-1');
      expect(result).toBeNull();
    });

    it('parses self-hosted Jira when config matches', async () => {
      const { command } = await buildCommand();
      const configService = (command as any).configService as ConfigService;
      jest.spyOn(configService, 'get').mockImplementation((key: string) => {
        if (key === 'atlassian.baseUrl') return 'https://jira.mycompany.com';
        if (key === 'tracker') return 'jira';
        return undefined;
      });

      const result = (command as any).parseTrackerSource('https://jira.mycompany.com/browse/PROJ-1');
      expect(result).toEqual({ ticketKey: 'PROJ-1' });
    });
  });

  describe('fetchSource routes Jira browse URLs through tracker', () => {
    it('calls fetchFromTracker for Jira browse URLs instead of fetchFromUrl', async () => {
      const { command } = await buildCommand();
      const fetchFromTrackerSpy = jest
        .spyOn(command as any, 'fetchFromTracker')
        .mockResolvedValue({ type: 'ticket', source: 'PROJ-3371', content: 'Ticket content' });
      const fetchFromUrlSpy = jest
        .spyOn(command as any, 'fetchFromUrl')
        .mockResolvedValue({ type: 'url', source: 'https://example.atlassian.net/browse/PROJ-3371', content: 'HTML' });

      await (command as any).fetchSource('https://example.atlassian.net/browse/PROJ-3371', 'jira', 'my-repo');

      expect(fetchFromTrackerSpy).toHaveBeenCalledWith('PROJ-3371', 'jira', 'my-repo');
      expect(fetchFromUrlSpy).not.toHaveBeenCalled();
    });
  });
});
