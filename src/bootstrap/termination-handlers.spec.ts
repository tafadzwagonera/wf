import { appendToLogFile } from '../common/logger/log-file-writer';
import { registerTerminationHandlers } from './termination-handlers';

jest.mock('../common/logger/log-file-writer', () => ({ appendToLogFile: jest.fn() }));

const mockAppendToLogFile = jest.mocked(appendToLogFile);

describe('registerTerminationHandlers', () => {
  let mockExit: jest.SpyInstance;

  beforeEach(() => {
    mockAppendToLogFile.mockClear();
    mockExit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)('exits with code %s -> %i so the exit hooks run', (signal, exitCode) => {
    const before = process.listeners(signal);

    registerTerminationHandlers();
    const added = process.listeners(signal).filter(listener => !before.includes(listener));
    for (const listener of added) {
      listener(signal);
      process.off(signal, listener);
    }

    expect(added).toHaveLength(1);
    expect(mockExit.mock.calls).toEqual([[exitCode]]);
    expect(mockAppendToLogFile.mock.calls).toEqual([
      ['WARN', `signal.received signal=${signal} exitCode=${exitCode}`, 'termination'],
    ]);
  });
});
