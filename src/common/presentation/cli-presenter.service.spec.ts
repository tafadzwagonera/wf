import * as logFileWriter from '../logger/log-file-writer';
import { CliPresenter } from './cli-presenter.service';

describe('CliPresenter', () => {
  afterEach(() => jest.restoreAllMocks());

  it('prints stage headers and separators', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new CliPresenter();

    presenter.stageHeader(2, 'Generate Implementation Plan');
    presenter.separator();

    const output = consoleLogSpy.mock.calls.map(([value]) => String(value)).join('\n');
    expect(output).toContain('🤖 STAGE 2: Generate Implementation Plan');
    expect(output).toContain('─'.repeat(70));
  });

  it('prints progress, outcomes, details, and summary blocks', () => {
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const presenter = new CliPresenter();

    presenter.progress('Checking state');
    presenter.outcome('success', 'Plan generated');
    presenter.detail('Summary', 'Fix login');
    presenter.summaryBlock([{ label: 'Action', value: 'fix' }]);

    const output = consoleLogSpy.mock.calls.flat().map(String).join('\n');
    expect(output).toContain('Checking state');
    expect(output).toContain('Plan generated');
    expect(output).toContain('Summary');
    expect(output).toContain('Action');
  });
});

describe('CliPresenter file log', () => {
  afterEach(() => jest.restoreAllMocks());

  it('mirrors stage headers, progress, outcomes and details to the file log without colour codes', () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
    const presenter = new CliPresenter();

    presenter.stageHeader(2, 'Generate Implementation Plan');
    presenter.progress('Correlated prior plans (shop-v1.1):');
    presenter.outcome('warning', 'Plan quality violations persisted after retry');
    presenter.detail('Saved to', '/tmp/plan.json');

    expect(appendSpy.mock.calls).toEqual([
      ['INFO', 'STAGE 2: Generate Implementation Plan', 'presenter'],
      ['INFO', 'Correlated prior plans (shop-v1.1):', 'presenter'],
      ['WARN', '⚠ Plan quality violations persisted after retry', 'presenter'],
      ['INFO', 'Saved to: /tmp/plan.json', 'presenter'],
    ]);
  });

  it('does not write separators to the file log', () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

    new CliPresenter().separator();

    expect(appendSpy).not.toHaveBeenCalled();
  });
});
