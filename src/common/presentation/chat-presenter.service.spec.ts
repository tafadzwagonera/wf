import { ChatPresenter } from './chat-presenter.service';
import { ConsolaService } from './consola.service';
import { colors } from './theme';

const createMockConsola = () => ({ print: jest.fn() });

const createPresenter = () => {
  const mockConsola = createMockConsola();
  const presenter = new ChatPresenter(mockConsola as unknown as ConsolaService);
  return { presenter, mockConsola };
};

describe('ChatPresenter', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['plain', 'hello'],
    ['dim', 'hello'],
    ['muted', 'hello'],
    ['accent', 'hello'],
    ['white', 'hello'],
    ['success', 'hello'],
  ] as const)('prints the text of a %s line unchanged', (method, message) => {
    const { presenter, mockConsola } = createPresenter();

    presenter[method](message);

    expect(mockConsola.print).toHaveBeenCalledTimes(1);
    expect(mockConsola.print.mock.calls[0][0]).toContain(message);
  });

  it('prints a blank line as an empty string', () => {
    const { presenter, mockConsola } = createPresenter();

    presenter.blank();

    expect(mockConsola.print.mock.calls).toEqual([['']]);
  });

  it('logs warnings at WARN and errors at ERROR', () => {
    const { presenter, mockConsola } = createPresenter();

    presenter.warning('careful');
    presenter.error('broken');

    expect(mockConsola.print.mock.calls[0][0]).toContain('careful');
    expect(mockConsola.print.mock.calls[0][1]).toEqual({ level: 'WARN' });
    expect(mockConsola.print.mock.calls[1][0]).toContain('broken');
    expect(mockConsola.print.mock.calls[1][1]).toEqual({ level: 'ERROR' });
  });

  it('prints a title containing the message for every tone', () => {
    const { presenter, mockConsola } = createPresenter();

    presenter.title('Chat', 'cyan');
    presenter.title('Chat', 'magenta');
    presenter.title('Chat');

    expect(mockConsola.print).toHaveBeenCalledTimes(3);
    for (const call of mockConsola.print.mock.calls) expect(call[0]).toContain('Chat');
  });

  it('prints response lines dimmed for code fences, accented for text and untouched when blank', () => {
    const { presenter, mockConsola } = createPresenter();

    presenter.responseLine('```ts');
    presenter.responseLine('- item');
    presenter.responseLine('   ');

    expect(mockConsola.print.mock.calls).toEqual([[colors.dim('```ts')], [colors.cyan('- item')], ['   ']]);
  });

  it('prints token lines, history headers and verdicts with their tones', () => {
    const { presenter, mockConsola } = createPresenter();

    presenter.tokenLine('Total', 5);
    presenter.historyEntryHeader('user', 0, 'Claude');
    presenter.historyEntryHeader('assistant', 1, 'Claude');
    presenter.verdict(true, '✔ ok');
    presenter.verdict(false, '✗ no');

    expect(mockConsola.print.mock.calls).toEqual([
      [colors.dim('Total: 5')],
      [colors.cyan('💬 You [1]:')],
      [colors.magenta('🤖 Claude [2]:')],
      [colors.green('✔ ok')],
      [colors.red('✗ no')],
    ]);
  });

  it('prints section headers with a 70-character rule and footers', () => {
    const { presenter, mockConsola } = createPresenter();
    const rule = colors.gray('─'.repeat(70));

    presenter.sectionHeader('Help');
    presenter.sectionHeader('Help', true);
    presenter.sectionFooter();

    expect(mockConsola.print.mock.calls).toEqual([
      [`\n${colors.bold(colors.cyan('Help'))}\n${rule}`],
      [`\n${colors.bold(colors.cyan('Help'))}\n${rule}\n`],
      [`\n${rule}\n`],
    ]);
  });
});
