import { Injectable, Optional } from '@nestjs/common';
import { clearLine, createInterface, cursorTo, type Interface, type Key } from 'node:readline';
import { ChatPresenter } from '../../../common/presentation/chat-presenter.service';
import { colors } from '../../../common/presentation/theme';
import { ConversationMessage, ConversationContext, WorkflowStage } from './interfaces';
import { formatApprovalVerdict } from '../../../common/presentation/approval-verdict';
import { AiService } from '../ai.service';

const CLOSED_INPUT_ANSWER = 'exit';

type CursorPosition = ReturnType<Interface['getCursorPos']>;

interface TtyWritableInterface extends Omit<Interface, 'line' | 'cursor'> {
  line: string;
  cursor: number;
  _ttyWrite(s: string, key: Key): void;
  _refreshLine(): void;
}

const isEndOfLineBackspace = (rl: TtyWritableInterface, key: Key): boolean =>
  key?.name === 'backspace' && !key.ctrl && !key.meta && rl.line.length > 0 && rl.cursor === rl.line.length;

const staysOnSameRowInsideLine = (before: CursorPosition, after: CursorPosition): boolean =>
  before.rows === after.rows && before.cols > 0 && after.cols > 0;

const eraseLastCodePoint = (rl: TtyWritableInterface, output: NodeJS.WritableStream): void => {
  const before = rl.getCursorPos();
  rl.line = Array.from(rl.line).slice(0, -1).join('');
  rl.cursor = rl.line.length;
  const after = rl.getCursorPos();
  if (staysOnSameRowInsideLine(before, after)) {
    cursorTo(output, after.cols);
    clearLine(output, 1);
    return;
  }
  rl._refreshLine();
};

const supportsFlickerFreeBackspace = (rl: TtyWritableInterface): boolean =>
  typeof rl._ttyWrite === 'function' && typeof rl.getCursorPos === 'function' && process.env['TERM'] !== 'dumb';

const installFlickerFreeBackspace = (rl: TtyWritableInterface, output: NodeJS.WritableStream): void => {
  if (!supportsFlickerFreeBackspace(rl)) return;
  const boundTtyWrite = rl._ttyWrite.bind(rl);
  rl._ttyWrite = (s: string, key: Key) =>
    isEndOfLineBackspace(rl, key) ? eraseLastCodePoint(rl, output) : boundTtyWrite(s, key);
};

const openTerminalInterface = (): Interface => {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  if (process.stdin.isTTY) installFlickerFreeBackspace(rl as unknown as TtyWritableInterface, process.stdout);
  return rl;
};

const askQuestion = (rl: Interface, prompt: string): Promise<string> =>
  new Promise<string>(resolve => rl.question(prompt, resolve));

/**
 * Format the header line for a chat intro given a stage and provider name.
 *
 * @param stage - Current workflow stage
 * @param provider - Short provider name
 * @returns Formatted header string
 */
const formatIntroHeader = (stage: WorkflowStage, provider: string): string =>
  `Current Stage: ${stage.toUpperCase()} | Provider: ${provider}`;

/**
 * Build the chat prompt message for a given turn.
 *
 * @param turnNumber - Current turn number
 * @param turnsLeft - Remaining turns
 * @param maxTurns - Maximum allowed turns
 * @returns Formatted prompt string
 */
const buildPromptMessage = (turnNumber: number, turnsLeft: number, maxTurns: number): string =>
  colors.cyan(`💬 You [${turnsLeft} turns left (${turnNumber}/${maxTurns})]: `);

/**
 * Service for handling CLI UI for interactive chat sessions
 *
 * Manages user input, message display, and formatting for
 * terminal-based conversations with the configured AI provider.
 */
@Injectable()
export class ChatUIService {
  private readLine = async (prompt: string): Promise<string> => {
    const rl = openTerminalInterface();
    const closedBeforeAnswer = new Promise<string>(resolve => rl.once('close', () => resolve(CLOSED_INPUT_ANSWER)));
    rl.on('SIGINT', () => {
      rl.close();
      process.kill(process.pid, 'SIGINT');
    });
    try {
      return await Promise.race([askQuestion(rl, prompt), closedBeforeAnswer]);
    } finally {
      rl.close();
    }
  };

  constructor(
    private readonly aiService: AiService,
    @Optional() private readonly presenter: ChatPresenter = new ChatPresenter(),
  ) {}

  /**
   * Display introduction to chat session with context
   *
   * @param stage - Current workflow stage
   * @param context - Conversation context
   */
  displayChatIntro(stage: WorkflowStage, context: ConversationContext): void {
    const provider = this.aiService.getProviderShortName(stage);
    this.presenter.title('\n💬 Interactive Chat Mode', 'cyan');
    this.presenter.muted('─'.repeat(70));
    this.presenter.muted(`You can now discuss the output with ${provider}. Type "exit" to continue.`);
    this.presenter.blank();
    this.presenter.dim('Commands: Type your question, "history", "help", or "exit"');
    this.presenter.blank();
    this.presenter.muted('━'.repeat(70));
    this.presenter.title(formatIntroHeader(stage, provider));
    if (context.stageOutput) this.displayStageContext(stage, context.stageOutput);
    this.presenter.muted('━'.repeat(70));
    this.presenter.blank();
  }

  /**
   * Display stage-specific context information
   *
   * @param stage - Workflow stage
   * @param output - Stage output data
   */
  private displayStageContext(stage: WorkflowStage, output: any): void {
    if (stage === 'plan' && output.summary) {
      this.presenter.dim(`Plan Summary: ${output.summary}`);
      if (output.estimatedComplexity) {
        this.presenter.dim(`Complexity: ${output.estimatedComplexity.toUpperCase()}`);
      }
    } else if (stage === 'review' && output.summary) {
      this.presenter.dim(`Review Summary: ${output.summary}`);
      if (output.approved !== undefined) {
        const status = (output.approved ? '✔ ' : '✗ ') + formatApprovalVerdict(output);
        this.presenter.verdict(Boolean(output.approved), status);
      }
    }
  }

  /**
   * Prompt user for input
   *
   * @param conversationTurn - Current turn number
   * @param maxTurns - Maximum turns allowed
   * @returns User input and exit flag
   */
  async promptUserInput(conversationTurn: number, maxTurns: number): Promise<{ input: string; shouldExit: boolean }> {
    const turnsLeft = maxTurns - conversationTurn;
    const prompt = buildPromptMessage(conversationTurn, turnsLeft, maxTurns);
    let input = '';
    while (!input) {
      input = (await this.readLine(prompt)).trim();
      if (!input) this.presenter.warning('Please enter a message or command');
    }
    return { input, shouldExit: this.isExitCommand(input) };
  }

  /**
   * Check if input is an exit command
   *
   * @param input - User input
   * @returns True if exit command
   */
  private isExitCommand(input: string): boolean {
    const exitCommands = ['exit', 'quit', 'continue'];
    return exitCommands.includes(input.toLowerCase());
  }

  /**
   * Display assistant response with formatting
   *
   * @param message - Assistant message
   * @param stage - Workflow stage for provider resolution
   */
  displayAssistantResponse(message: ConversationMessage, stage: WorkflowStage): void {
    this.presenter.blank();
    this.presenter.title(`🤖 ${this.aiService.getProviderShortName(stage)}:`, 'magenta');
    this.presenter.blank();
    for (const line of message.content.split('\n')) this.presenter.responseLine(line);
    this.presenter.blank();
  }

  /**
   * Display token usage statistics
   *
   * @param currentUsage - Token usage for current message
   * @param totalUsage - Total token usage for conversation
   */
  displayTokenUsage(
    currentUsage: { inputTokens: number; outputTokens: number },
    totalUsage: { input: number; output: number }
  ): void {
    const current = currentUsage.inputTokens + currentUsage.outputTokens;
    const conversationTotal = totalUsage.input + totalUsage.output;
    this.presenter.tokenLine(
      `📊 Tokens: Input: ${currentUsage.inputTokens} | Output: ${currentUsage.outputTokens} | Total`,
      current
    );
    this.presenter.dim(
      `   Conversation Total: ${conversationTotal} (${totalUsage.input} in, ${totalUsage.output} out)`
    );
    this.presenter.blank();
  }

  /**
   * Render a single history message to the console.
   *
   * @param msg - Conversation message to render
   * @param index - Zero-based message index
   * @param provider - Short provider name
   */
  private renderHistoryMessage(msg: ConversationMessage, index: number, provider: string): void {
    const preview = msg.content.length > 150 ? `${msg.content.substring(0, 150)}...` : msg.content;
    this.presenter.blank();
    this.presenter.historyEntryHeader(msg.role === 'user' ? 'user' : 'assistant', index, provider);
    this.presenter.dim(`  ${msg.timestamp.toLocaleString()}`);
    this.presenter.plain(`  ${preview}`);
    if (msg.tokenUsage) this.presenter.dim(`  Tokens: ${msg.tokenUsage.inputTokens + msg.tokenUsage.outputTokens}`);
  }

  /**
   * Display conversation history
   *
   * @param messages - All conversation messages
   * @param stage - Workflow stage for provider resolution
   */
  displayConversationHistory(messages: ConversationMessage[], stage: WorkflowStage): void {
    const provider = this.aiService.getProviderShortName(stage);
    this.presenter.sectionHeader('📜 Conversation History');
    if (messages.length === 0) this.presenter.dim('No messages yet');
    for (const [index, msg] of messages.entries()) this.renderHistoryMessage(msg, index, provider);
    this.presenter.sectionFooter();
  }

  /**
   * Display help information
   *
   * @param stage - Workflow stage for provider resolution
   */
  displayHelp(stage: WorkflowStage): void {
    const provider = this.aiService.getProviderShortName(stage);
    this.presenter.sectionHeader('💡 Chat Commands', true);
    this.presenter.white(`  • Type any question or message to chat with ${provider}`);
    this.presenter.white('  • "history" - View conversation history');
    this.presenter.white('  • "help" - Show this help message');
    this.presenter.white('  • "exit", "quit", "continue" - End chat and resume workflow');
    this.presenter.blank();
    this.presenter.dim(`  - Ask ${provider} to explain steps in more detail`);
    this.presenter.dim('  - Discuss potential issues or alternative approaches');
    this.presenter.dim('  - Request clarification on review findings');
    this.presenter.sectionFooter();
  }

  /**
   * Display chat session end message
   *
   * @param filePath - Path to saved conversation file
   */
  displayChatEnd(filePath: string): void {
    this.presenter.blank();
    this.presenter.success(`✔ Chat session saved to: ${colors.bold(filePath)}`);
    this.presenter.success('✔ Resuming workflow...');
    this.presenter.blank();
  }

  /**
   * Display error message
   *
   * @param message - Error message
   */
  displayError(message: string): void {
    this.presenter.blank();
    this.presenter.error(`✖ Error: ${message}`);
    this.presenter.blank();
  }

  /**
   * Display warning message
   *
   * @param message - Warning message
   */
  displayWarning(message: string): void {
    this.presenter.blank();
    this.presenter.warning(`⚠ Warning: ${message}`);
    this.presenter.blank();
  }

  /**
   * Display max turns reached message
   *
   * @param maxTurns - Maximum turns allowed
   */
  displayMaxTurnsReached(maxTurns: number): void {
    this.presenter.blank();
    this.presenter.warning(`⚠ Maximum conversation turns (${maxTurns}) reached. Ending chat session.`);
    this.presenter.blank();
  }
}
