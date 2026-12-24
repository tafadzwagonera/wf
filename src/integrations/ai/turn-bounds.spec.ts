import { appendToLogFile } from '../../common/logger/log-file-writer';
import { raceChatTurnBounds, withActivity } from './turn-bounds';

jest.mock('../../common/logger/log-file-writer', () => ({ appendToLogFile: jest.fn() }));

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

describe('raceChatTurnBounds restartClock', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    (appendToLogFile as jest.Mock).mockClear();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('restarts the wall clock when a pass calls restartClock', async () => {
    const result = raceChatTurnBounds({
      logLabel: 'test-label',
      turnTimeouts: { wallClockMs: 100, inactivityMs: 0 },
      run: async ({ restartClock }) => {
        await sleep(80);
        restartClock();
        await sleep(80);
        return 'done';
      },
    });
    await jest.advanceTimersByTimeAsync(80);
    await jest.advanceTimersByTimeAsync(80);
    await expect(result).resolves.toBe('done');
  });

  it('times out a run that never restarts the clock', async () => {
    const result = raceChatTurnBounds({
      logLabel: 'claude-agent-sdk',
      turnTimeouts: { wallClockMs: 100, inactivityMs: 0 },
      run: async () => {
        await sleep(80);
        await sleep(80);
        return 'done';
      },
    });
    const assertion = expect(result).rejects.toMatchObject({ category: 'stall', details: { subtype: 'timeout' } });
    await jest.advanceTimersByTimeAsync(80);
    await jest.advanceTimersByTimeAsync(80);
    await assertion;
    expect(appendToLogFile).toHaveBeenCalled();
    expect((appendToLogFile as jest.Mock).mock.calls[0]).toEqual(['ERROR', 'agent.timeout wallClockMs=100', 'claude-agent-sdk']);
  });

  it('re-arms the inactivity timer on restartClock', async () => {
    const result = raceChatTurnBounds({
      logLabel: 'test-label',
      turnTimeouts: { wallClockMs: 0, inactivityMs: 100 },
      run: async ({ restartClock }) => {
        await sleep(80);
        restartClock();
        await sleep(80);
        return 'done';
      },
    });
    await jest.advanceTimersByTimeAsync(80);
    await jest.advanceTimersByTimeAsync(80);
    await expect(result).resolves.toBe('done');
  });

  it('logs an inactivity timeout under the caller label', async () => {
    const result = raceChatTurnBounds({
      logLabel: 'openai-agent',
      turnTimeouts: { wallClockMs: 0, inactivityMs: 100 },
      run: async () => {
        await sleep(150);
        return 'done';
      },
    });
    const assertion = expect(result).rejects.toMatchObject({
      category: 'stall', details: { subtype: 'inactivity_timeout' },
    });
    await jest.advanceTimersByTimeAsync(150);
    await assertion;
    expect(appendToLogFile).toHaveBeenCalled();
    expect((appendToLogFile as jest.Mock).mock.calls[0]).toEqual([
      'ERROR', 'agent.inactivity_timeout inactivityMs=100', 'openai-agent',
    ]);
  });
});

describe('raceChatTurnBounds keepAlive', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    (appendToLogFile as jest.Mock).mockClear();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('keeps a run alive while keepAlive work is pending past inactivityMs', async () => {
    const result = raceChatTurnBounds({
      logLabel: 'test-label',
      turnTimeouts: { wallClockMs: 0, inactivityMs: 100 },
      run: async ({ keepAlive }) => {
        await keepAlive(sleep(350));
        return 'done';
      },
    });
    await jest.advanceTimersByTimeAsync(350);
    await expect(result).resolves.toBe('done');
    const timeoutLogs = (appendToLogFile as jest.Mock).mock.calls.filter(
      call => String(call[1]).includes('agent.inactivity_timeout'),
    );
    expect(timeoutLogs).toHaveLength(0);
  });

  it('re-arms the inactivity timer once keepAlive work settles', async () => {
    const result = raceChatTurnBounds({
      logLabel: 'test-label',
      turnTimeouts: { wallClockMs: 0, inactivityMs: 100 },
      run: async ({ keepAlive }) => {
        await keepAlive(sleep(50));
        await sleep(150);
        return 'done';
      },
    });
    const assertion = expect(result).rejects.toMatchObject({
      category: 'stall', details: { subtype: 'inactivity_timeout' },
    });
    await jest.advanceTimersByTimeAsync(200);
    await assertion;
    expect(appendToLogFile).toHaveBeenCalled();
    expect((appendToLogFile as jest.Mock).mock.calls[0]).toEqual([
      'ERROR', 'agent.inactivity_timeout inactivityMs=100', 'test-label',
    ]);
  });

  it('arms no heartbeat when inactivityMs is 0', async () => {
    const result = raceChatTurnBounds({
      logLabel: 'test-label',
      turnTimeouts: { wallClockMs: 0, inactivityMs: 0 },
      run: async ({ keepAlive }) => keepAlive(sleep(50).then(() => 'done')),
    });
    await jest.advanceTimersByTimeAsync(10);
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(40);
    await expect(result).resolves.toBe('done');
  });
});

describe('withActivity', () => {
  it('touches once per streamed message and yields every message in order', async () => {
    const source = (async function* () {
      yield 1;
      yield 2;
      yield 3;
    })();
    const mockTouch = jest.fn();
    const collected: number[] = [];
    for await (const message of withActivity(source, mockTouch)) {
      collected.push(message);
    }
    expect(collected).toEqual([1, 2, 3]);
    expect(mockTouch.mock.calls).toHaveLength(3);
  });
});
