import * as fs from 'node:fs';
import * as path from 'node:path';
import { getWfLogDir } from '../utils/wf-paths';
import { ConsolaService } from './consola.service';

jest.mock('fs');

describe('ConsolaService', () => {
  const timestamp = '2026-12-05T12:34:56.000Z';
  let mockOutput: jest.SpyInstance;
  let mockError: jest.SpyInstance;
  const mockExists = jest.mocked(fs.existsSync);
  const mockAppend = jest.mocked(fs.appendFileSync);

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date(timestamp));
    mockOutput = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mockError = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    jest.spyOn(console, 'log').mockImplementation(message => {
      process.stdout.write(String(message) + '\n');
    });
    mockExists.mockReturnValue(true);
    mockAppend.mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  const expectBoundaries = (output: string[], entries: string[]): void => {
    const directory = getWfLogDir();
    const logFile = path.join(directory, 'agent-2026-12-05.log');
    expect(Date.now()).toBe(Date.parse(timestamp));
    expect(mockOutput.mock.calls.map(call => call[0])).toEqual(output);
    expect(mockOutput).toHaveBeenCalledTimes(output.length);
    expect(mockError.mock.calls).toEqual([]);
    expect(mockExists.mock.calls).toEqual(entries.map(() => [directory]));
    expect(mockAppend.mock.calls).toEqual(entries.map(entry => [logFile, `${timestamp} ${entry}\n`]));
  };

  it('writes each displayed line to stdout and the log', () => {
    new ConsolaService().print('first\nsecond', { level: 'WARN', context: 'example' });
    expectBoundaries(['first\nsecond\n'], ['[WARN] [example] first', '[WARN] [example] second']);
  });

  it.each(['INFO', 'WARN', 'ERROR'] as const)('writes %s to stdout and the log', level => {
    new ConsolaService().print('\u001b[31mhello\u001b[39m', { level, context: 'test' });
    expectBoundaries(['\u001b[31mhello\u001b[39m\n'], [`[${level}] [test] hello`]);
  });

  it('suppresses stdout and file logging when silent', () => {
    new ConsolaService().print('hidden', { silent: true });
    expectBoundaries([], []);
  });

  it('prints a blank line', () => {
    new ConsolaService().print('');
    expectBoundaries(['\n'], ['[INFO] [presenter] ']);
  });

  it('keeps stdout when writing the log fails', () => {
    mockAppend.mockImplementation(() => {
      throw new Error('disk');
    });
    new ConsolaService().print('visible');
    expectBoundaries(['visible\n'], ['[INFO] [presenter] visible']);
  });

  it('writes stderr-stream messages with console.error and skips log-file writes when logToFile is false', () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = jest.spyOn(console, 'log');
    const service = new ConsolaService();

    service.print('boom', { stream: 'stderr', logToFile: false });

    expect(errorSpy.mock.calls).toEqual([['boom']]);
    expect(logSpy).not.toHaveBeenCalled();
    expect(mockAppend).not.toHaveBeenCalled();
  });
});
