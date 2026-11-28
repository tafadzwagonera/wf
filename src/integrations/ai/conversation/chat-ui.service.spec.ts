import { EventEmitter } from 'node:events';
import { clearLine, createInterface, cursorTo } from 'node:readline';
import { Test, TestingModule } from '@nestjs/testing';
import { ChatUIService } from './chat-ui.service';
import { ConversationMessage } from './interfaces';
import { AiService, REVIEW_VERDICT_APPROVED } from '../ai.service';
import { restoreEnv, withEnv } from '../../../common/testing/env';

jest.mock('node:readline', () => ({ createInterface: jest.fn(), cursorTo: jest.fn(), clearLine: jest.fn() }));

// Mock chalk before any imports
jest.mock('chalk', () => {
  const identity = (s: any) => s;

  // Create chainable color methods
  const createChain = () => {
    const chain: any = identity;
    chain.bold = identity;
    chain.dim = identity;
    chain.italic = identity;
    chain.underline = identity;
    chain.inverse = identity;
    chain.strikethrough = identity;
    chain.black = identity;
    chain.red = identity;
    chain.green = identity;
    chain.yellow = identity;
    chain.blue = identity;
    chain.magenta = identity;
    chain.cyan = identity;
    chain.white = identity;
    chain.gray = identity;
    chain.grey = identity;
    return chain;
  };

  const chalk = createChain();
  chalk.bold = createChain();
  chalk.bold.cyan = identity;
  chalk.bold.magenta = identity;

  return {
    default: chalk,
    ...chalk,
  };
});

describe('ChatUIService', () => {
  let service: ChatUIService;
  let consoleLogSpy: jest.SpyInstance;
  const mockAiService = {
    getProviderShortName: jest.fn(() => 'Claude'),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ChatUIService,
        {
          provide: AiService,
          useValue: mockAiService,
        },
      ],
    }).compile();

    service = module.get<ChatUIService>(ChatUIService);

    // Spy on console.log
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();
  });

  afterEach(() => {
    consoleLogSpy?.mockRestore();
    jest.restoreAllMocks();
    jest.clearAllMocks();
    mockAiService.getProviderShortName.mockImplementation(() => 'Claude');
  });

  describe('displayChatIntro', () => {
    it('should display chat introduction', () => {
      const context = {
        ticketKey: 'TEST-123',
        stage: 'plan' as const,
        workflowState: { ticketContent: 'Test' },
      };

      service.displayChatIntro('plan', context);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Interactive Chat Mode'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Current Stage: PLAN'));
    });

    it('should display plan context when available', () => {
      const context = {
        ticketKey: 'TEST-123',
        stage: 'plan' as const,
        stageOutput: {
          summary: 'Fix authentication bug',
          estimatedComplexity: 'medium',
        },
        workflowState: { ticketContent: 'Test' },
      };

      service.displayChatIntro('plan', context);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Plan Summary: Fix authentication bug'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Complexity: MEDIUM'));
    });

    it('should display review context when available', () => {
      const context = {
        ticketKey: 'TEST-123',
        stage: 'review' as const,
        stageOutput: {
          summary: 'Code looks good',
          approved: true,
        },
        workflowState: { ticketContent: 'Test' },
      };

      service.displayChatIntro('review', context);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Review Summary: Code looks good'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining(REVIEW_VERDICT_APPROVED));
    });

    it('should show the veto reason for a partial review output without throwing', () => {
      const context = {
        ticketKey: 'TEST-123',
        stage: 'review' as const,
        stageOutput: {
          summary: 'Code is unclear',
          approved: false,
          modelApproved: false,
          approvalReason: 'Scope is unclear',
        },
        workflowState: { ticketContent: 'Test' },
      };

      expect(() => service.displayChatIntro('review', context)).not.toThrow();

      expect(consoleLogSpy).toHaveBeenCalledWith('✗ Changes requested: model veto — Scope is unclear');
    });

    it('should show a bare changes-requested verdict for a legacy partial output', () => {
      const context = {
        ticketKey: 'TEST-123',
        stage: 'review' as const,
        stageOutput: { summary: 'Old review', approved: false },
        workflowState: { ticketContent: 'Test' },
      };

      service.displayChatIntro('review', context);

      expect(consoleLogSpy).toHaveBeenCalledWith('✗ Changes requested');
    });
  });

  describe('promptUserInput', () => {
    it.each(['exit', 'quit', 'continue', 'EXIT', 'Quit'])('should flag "%s" as an exit command', async cmd => {
      const mockReadLine = jest.fn().mockResolvedValueOnce(cmd);
      (service as any).readLine = mockReadLine;

      const result = await service.promptUserInput(1, 20);

      expect(result).toEqual({ input: cmd, shouldExit: true });
      expect(mockReadLine).toHaveBeenCalledTimes(1);
    });

    it('should not flag regular messages as exit', async () => {
      const mockReadLine = jest.fn().mockResolvedValueOnce('Can you explain this?');
      (service as any).readLine = mockReadLine;

      const result = await service.promptUserInput(1, 20);

      expect(result).toEqual({ input: 'Can you explain this?', shouldExit: false });
    });

    it('should display remaining turns in prompt message', async () => {
      const mockReadLine = jest.fn().mockResolvedValueOnce('hello');
      (service as any).readLine = mockReadLine;

      await service.promptUserInput(2, 20);

      expect(mockReadLine).toHaveBeenCalledTimes(1);
      expect(mockReadLine.mock.calls[0][0]).toContain('18 turns left (2/20)');
    });

    it('should trim whitespace from input', async () => {
      const mockReadLine = jest.fn().mockResolvedValueOnce('  test message  ');
      (service as any).readLine = mockReadLine;

      const result = await service.promptUserInput(1, 20);

      expect(result.input).toBe('test message');
    });

    it('should re-prompt when input is blank', async () => {
      const mockReadLine = jest.fn().mockResolvedValueOnce('   ').mockResolvedValueOnce('hello');
      (service as any).readLine = mockReadLine;

      const result = await service.promptUserInput(1, 20);

      expect(result).toEqual({ input: 'hello', shouldExit: false });
      expect(mockReadLine).toHaveBeenCalledTimes(2);
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Please enter a message or command'));
    });
  });

  describe('readLine', () => {
    const mockCreateInterface = createInterface as unknown as jest.Mock;

    const answerWith = (answer: string) => (_prompt: string, callback: (answer: string) => void) => callback(answer);
    const neverAnswer = () => undefined;

    type CursorPos = { rows: number; cols: number };

    const createMockReadline = (
      question: (prompt: string, callback: (answer: string) => void) => void,
      cursorPositions: CursorPos[] = []
    ) => {
      const mockReadline: any = new EventEmitter();
      mockReadline.question = jest.fn(question);
      mockReadline.close = jest.fn(() => mockReadline.emit('close'));
      mockReadline._ttyWrite = jest.fn();
      mockReadline._refreshLine = jest.fn();
      mockReadline.line = '';
      mockReadline.cursor = 0;
      mockReadline.getCursorPos = jest.fn();
      for (const position of cursorPositions) mockReadline.getCursorPos.mockReturnValueOnce(position);
      mockCreateInterface.mockReturnValue(mockReadline);
      return mockReadline;
    };

    const setStdinIsTTY = (isTTY: boolean | undefined) => {
      const originalIsTTY = process.stdin.isTTY;
      Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true });
      return () => Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTTY, configurable: true });
    };

    it('should return the typed answer and close the interface', async () => {
      const mockReadline = createMockReadline(answerWith('typed answer'));

      const answer = await (service as any).readLine('prompt> ');

      expect(answer).toBe('typed answer');
      expect(mockReadline.question).toHaveBeenCalledTimes(1);
      expect(mockReadline.question.mock.calls[0][0]).toBe('prompt> ');
      expect(mockReadline.close).toHaveBeenCalledTimes(1);
    });

    it('should resolve to exit when stdin closes before an answer', async () => {
      const mockReadline = createMockReadline(neverAnswer);

      const pending = (service as any).readLine('prompt> ');
      mockReadline.emit('close');

      await expect(pending).resolves.toBe('exit');
    });

    it('should close the interface and re-raise SIGINT on Ctrl+C', async () => {
      const mockReadline = createMockReadline(neverAnswer);
      const mockKill = jest.spyOn(process, 'kill').mockImplementation(() => true);

      const pending = (service as any).readLine('prompt> ');
      mockReadline.emit('SIGINT');
      await pending;

      expect(mockReadline.close).toHaveBeenCalled();
      expect(mockKill).toHaveBeenCalledWith(process.pid, 'SIGINT');
    });

    it.each([true, undefined])('should set terminal mode from stdin.isTTY=%s', async isTTY => {
      createMockReadline(answerWith('x'));
      const restoreIsTTY = setStdinIsTTY(isTTY);

      await (service as any).readLine('prompt> ');
      restoreIsTTY();

      expect(mockCreateInterface).toHaveBeenCalledWith(expect.objectContaining({ terminal: Boolean(isTTY) }));
    });

    describe('flicker-free backspace', () => {
      const pressBackspace = async (
        setup: { line: string; cursor?: number; before?: CursorPos; after?: CursorPos; key?: object; isTTY?: boolean }
      ) => {
        const { line, cursor = line.length, before, after, key = { name: 'backspace' }, isTTY = true } = setup;
        const mockReadline = createMockReadline(neverAnswer, before && after ? [before, after] : []);
        const originalTtyWrite = mockReadline._ttyWrite;
        mockReadline.line = line;
        mockReadline.cursor = cursor;
        const restoreIsTTY = setStdinIsTTY(isTTY);

        const pending = (service as any).readLine('prompt> ');
        const installedTtyWrite = mockReadline._ttyWrite;
        restoreIsTTY();
        installedTtyWrite('\x7f', key);
        mockReadline.emit('close');
        await pending;

        return { mockReadline, originalTtyWrite, installedTtyWrite };
      };

      it('should clear to end of line without a refresh when backspacing at end of line on one row', async () => {
        const { mockReadline, originalTtyWrite } = await pressBackspace({
          line: 'abc',
          before: { rows: 0, cols: 10 },
          after: { rows: 0, cols: 9 },
        });

        expect(mockReadline.line).toBe('ab');
        expect(mockReadline.cursor).toBe(2);
        expect(mockReadline.getCursorPos).toHaveBeenCalledTimes(2);
        expect(cursorTo).toHaveBeenCalledTimes(1);
        expect((cursorTo as jest.Mock).mock.calls[0]).toEqual([process.stdout, 9]);
        expect(clearLine).toHaveBeenCalledTimes(1);
        expect((clearLine as jest.Mock).mock.calls[0]).toEqual([process.stdout, 1]);
        expect(mockReadline._refreshLine).not.toHaveBeenCalled();
        expect(originalTtyWrite).not.toHaveBeenCalled();
      });

      it.each([
        ['crossing a row', { rows: 1, cols: 0 }, { rows: 0, cols: 39 }],
        ['starting at column 0', { rows: 0, cols: 0 }, { rows: 0, cols: 0 }],
        ['landing on column 0', { rows: 0, cols: 1 }, { rows: 0, cols: 0 }],
      ])('should fall back to a refresh when %s', async (_label, before, after) => {
        const { mockReadline, originalTtyWrite } = await pressBackspace({ line: 'abc', before, after });

        expect(mockReadline.getCursorPos).toHaveBeenCalledTimes(2);
        expect(mockReadline._refreshLine).toHaveBeenCalledTimes(1);
        expect(cursorTo).not.toHaveBeenCalled();
        expect(clearLine).not.toHaveBeenCalled();
        expect(originalTtyWrite).not.toHaveBeenCalled();
      });

      it('should remove a whole emoji code point', async () => {
        const { mockReadline } = await pressBackspace({
          line: 'ab👍',
          before: { rows: 0, cols: 10 },
          after: { rows: 0, cols: 9 },
        });

        expect(mockReadline.line).toBe('ab');
        expect(mockReadline.cursor).toBe(mockReadline.line.length);
        expect(mockReadline.getCursorPos).toHaveBeenCalledTimes(2);
      });

      it.each([
        ['an empty line', '', undefined, { name: 'backspace' }],
        ['a mid-line cursor', 'abc', 1, { name: 'backspace' }],
        ['a non-backspace key', 'abc', undefined, { name: 'a' }],
        ['ctrl+backspace', 'abc', undefined, { name: 'backspace', ctrl: true }],
        ['meta+backspace', 'abc', undefined, { name: 'backspace', meta: true }],
      ])('should delegate to the original handler for %s', async (_label, line, cursor, key) => {
        const { mockReadline, originalTtyWrite } = await pressBackspace({ line, cursor, key });

        expect(originalTtyWrite).toHaveBeenCalledTimes(1);
        expect(originalTtyWrite.mock.calls[0]).toEqual(['\x7f', key]);
        expect(mockReadline.getCursorPos).not.toHaveBeenCalled();
        expect(mockReadline._refreshLine).not.toHaveBeenCalled();
        expect(cursorTo).not.toHaveBeenCalled();
        expect(clearLine).not.toHaveBeenCalled();
      });

      it('should leave the readline handler untouched when it has no _ttyWrite', async () => {
        const mockReadline = createMockReadline(neverAnswer);
        delete mockReadline._ttyWrite;
        const restoreIsTTY = setStdinIsTTY(true);

        const pending = (service as any).readLine('prompt> ');
        restoreIsTTY();
        mockReadline.emit('close');
        await pending;

        expect(mockReadline._ttyWrite).toBeUndefined();
      });

      it('should not install a wrapper when TERM is dumb', async () => {
        withEnv({ TERM: 'dumb' });

        const { mockReadline, originalTtyWrite } = await pressBackspace({ line: 'abc', key: { name: 'a' } });
        restoreEnv();

        expect(mockReadline._ttyWrite).toBe(originalTtyWrite);
        expect(originalTtyWrite).toHaveBeenCalledTimes(1);
      });

      it('should not install a wrapper when stdin is not a TTY', async () => {
        const { mockReadline, originalTtyWrite } = await pressBackspace({
          line: 'abc',
          key: { name: 'a' },
          isTTY: false,
        });

        expect(mockReadline._ttyWrite).toBe(originalTtyWrite);
        expect(originalTtyWrite).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('displayAssistantResponse', () => {
    it('should display assistant message', () => {
      const message: ConversationMessage = {
        role: 'assistant',
        content: 'This is a response from Claude',
        timestamp: new Date(),
      };

      service.displayAssistantResponse(message, 'plan');

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Claude:'));
      expect(consoleLogSpy).toHaveBeenCalledWith('This is a response from Claude');
      expect(mockAiService.getProviderShortName).toHaveBeenCalledWith('plan');
    });

    it('should handle multiline content', () => {
      const message: ConversationMessage = {
        role: 'assistant',
        content: 'Line 1\nLine 2\nLine 3',
        timestamp: new Date(),
      };

      service.displayAssistantResponse(message, 'review');

      expect(consoleLogSpy).toHaveBeenCalledWith('Line 1');
      expect(consoleLogSpy).toHaveBeenCalledWith('Line 2');
      expect(consoleLogSpy).toHaveBeenCalledWith('Line 3');
      expect(mockAiService.getProviderShortName).toHaveBeenCalledWith('review');
    });

    it('should display stage-specific provider name', () => {
      mockAiService.getProviderShortName.mockReturnValue('Gemini');

      const message: ConversationMessage = {
        role: 'assistant',
        content: 'This is a response from Gemini',
        timestamp: new Date(),
      };

      service.displayAssistantResponse(message, 'review');

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Gemini:'));
      expect(mockAiService.getProviderShortName).toHaveBeenCalledWith('review');
    });
  });

  describe('displayTokenUsage', () => {
    it('should display token statistics', () => {
      const currentUsage = { inputTokens: 100, outputTokens: 50 };
      const totalUsage = { input: 500, output: 250 };

      service.displayTokenUsage(currentUsage, totalUsage);

      expect(consoleLogSpy).toHaveBeenCalledWith(
        expect.stringContaining('Tokens: Input: 100 | Output: 50 | Total: 150')
      );
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Conversation Total: 750 (500 in, 250 out)'));
    });
  });

  describe('displayConversationHistory', () => {
    it('should display empty history message', () => {
      service.displayConversationHistory([], 'plan');

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Conversation History'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('No messages yet'));
      expect(mockAiService.getProviderShortName).toHaveBeenCalledWith('plan');
    });

    it('should display message history', () => {
      const messages: ConversationMessage[] = [
        {
          role: 'user',
          content: 'Hello',
          timestamp: new Date('2026-03-18T10:00:00Z'),
        },
        {
          role: 'assistant',
          content: 'Hi there!',
          timestamp: new Date('2026-03-18T10:00:15Z'),
          tokenUsage: { inputTokens: 10, outputTokens: 5 },
        },
      ];

      service.displayConversationHistory(messages, 'review');

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('You [1]:'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Claude [2]:'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Hello'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Hi there!'));
      expect(mockAiService.getProviderShortName).toHaveBeenCalledWith('review');
    });

    it('should truncate long messages in history', () => {
      const longContent = 'a'.repeat(200);
      const messages: ConversationMessage[] = [
        {
          role: 'user',
          content: longContent,
          timestamp: new Date(),
        },
      ];

      service.displayConversationHistory(messages, 'implement');

      // Should display truncated version (150 chars + ...)
      const truncatedCalls = consoleLogSpy.mock.calls.filter(
        call => call[0] && typeof call[0] === 'string' && call[0].includes('...')
      );
      expect(truncatedCalls.length).toBeGreaterThan(0);
      expect(mockAiService.getProviderShortName).toHaveBeenCalledWith('implement');
    });
  });

  describe('displayHelp', () => {
    it('should display help information', () => {
      service.displayHelp('plan');

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Chat Commands'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('history'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('help'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('exit'));
      expect(mockAiService.getProviderShortName).toHaveBeenCalledWith('plan');
    });
  });

  describe('displayChatEnd', () => {
    it('should display end message with file path', () => {
      const filePath = '/path/to/conversation.json';

      service.displayChatEnd(filePath);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Chat session saved'));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining(filePath));
    });
  });

  describe('displayError', () => {
    it('should display error message', () => {
      service.displayError('Something went wrong');

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Error: Something went wrong'));
    });
  });

  describe('displayWarning', () => {
    it('should display warning message', () => {
      service.displayWarning('This is a warning');

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Warning: This is a warning'));
    });
  });

  describe('displayMaxTurnsReached', () => {
    it('should display max turns message', () => {
      service.displayMaxTurnsReached(20);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Maximum conversation turns (20) reached'));
    });
  });
});
