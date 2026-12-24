import { appendToLogFile } from '../../common/logger/log-file-writer';
import { AiProviderError } from '../../common/utils/errors';
import { CLI_INACTIVITY_TIMEOUT_MS } from './adapters/claude-cli-runner';

export const DEFAULT_STAGE_WALL_CLOCK_TIMEOUT_MS = 30 * 60 * 1000;

export const resolveStageTurnTimeouts = (
  configService: { get: <T>(key: string, defaultValue: T) => T }, stage: string,
): ChatTurnTimeouts => ({
  wallClockMs: configService.get<number>(`stages.${stage}.wallClockMs`, DEFAULT_STAGE_WALL_CLOCK_TIMEOUT_MS),
  inactivityMs: configService.get<number>(`stages.${stage}.inactivityMs`, CLI_INACTIVITY_TIMEOUT_MS),
});

export const withActivity = <T>(stream: AsyncIterable<T>, touch: () => void): AsyncIterable<T> =>
  (async function* () {
    for await (const message of stream) {
      touch();
      yield message;
    }
  })();

const makeKeepAlive = (touch: () => void, inactivityMs: number) => async <T>(work: Promise<T>): Promise<T> => {
  if (inactivityMs <= 0) return work;
  const handle = setInterval(touch, Math.max(1, Math.floor(inactivityMs / 2)));
  try {
    return await work;
  } finally {
    clearInterval(handle);
    touch();
  }
};

const makeInactivityTimer = (killFn: () => void, inactivityMs: number): { reset: () => void; clear: () => void } => {
  let handle: ReturnType<typeof setTimeout> | undefined | null;
  const reset = () => {
    if (handle === null) return;
    clearTimeout(handle);
    handle = inactivityMs > 0 ? setTimeout(() => killFn(), inactivityMs) : undefined;
  };
  const clear = () => {
    clearTimeout(handle ?? undefined);
    handle = null;
  };
  return { reset, clear };
};

const makeTimeoutError = (
  boundType: 'wallClockMs' | 'inactivityMs', turnTimeouts: ChatTurnTimeouts, logLabel: string,
): AiProviderError => {
  const { wallClockMs, inactivityMs } = turnTimeouts;
  const isWallClock = boundType === 'wallClockMs';
  const logMsg = isWallClock ? `agent.timeout wallClockMs=${wallClockMs}` : `agent.inactivity_timeout inactivityMs=${inactivityMs}`;
  const errorMsg = isWallClock ? `Agent chat turn timed out after ${wallClockMs / 1000}s.` : `Agent chat turn timed out after ${inactivityMs / 1000}s of inactivity.`;
  appendToLogFile('ERROR', logMsg, logLabel);
  return new AiProviderError(errorMsg, { subtype: isWallClock ? 'timeout' : 'inactivity_timeout' }, true, 'stall');
};

export type ChatTurnTimeouts = { wallClockMs: number; inactivityMs: number };

type ChatTurnDeadlineTimers = { touch: () => void; clear: () => void; restartClock: () => void };

const startWallClockTimer = (wallClockMs: number, expire: () => void): ReturnType<typeof setTimeout> | undefined =>
  wallClockMs > 0 ? setTimeout(expire, wallClockMs) : undefined;

const makeRestartableWallClock = (
  wallClockMs: number, expire: () => void,
): { restart: () => void; clear: () => void } => {
  let handle = startWallClockTimer(wallClockMs, expire);
  return {
    restart: () => {
      clearTimeout(handle);
      handle = startWallClockTimer(wallClockMs, expire);
    },
    clear: () => clearTimeout(handle),
  };
};

const startChatTurnDeadlineTimers = (
  turnTimeouts: ChatTurnTimeouts, expire: (boundType: 'wallClockMs' | 'inactivityMs') => void
): ChatTurnDeadlineTimers => {
  const inactivity = makeInactivityTimer(() => expire('inactivityMs'), turnTimeouts.inactivityMs);
  inactivity.reset();
  const wallclock = makeRestartableWallClock(turnTimeouts.wallClockMs, () => expire('wallClockMs'));
  return {
    touch: inactivity.reset,
    restartClock: () => (wallclock.restart(), inactivity.reset()),
    clear: () => (wallclock.clear(), inactivity.clear()),
  };
};

const createChatTurnDeadline = (
  turnTimeouts: ChatTurnTimeouts, logLabel: string, onExpire: () => void
): ChatTurnDeadlineTimers & { deadline: Promise<never> } => {
  let timers!: ChatTurnDeadlineTimers;
  const deadline = new Promise<never>((_resolve, reject) => {
    timers = startChatTurnDeadlineTimers(turnTimeouts, boundType => {
      onExpire();
      reject(makeTimeoutError(boundType, turnTimeouts, logLabel));
    });
  });
  return { deadline, touch: timers.touch, clear: timers.clear, restartClock: timers.restartClock };
};

const startChatTurnRun = <T>(run: () => Promise<T>): Promise<T> => {
  try {
    const runPromise = run();
    runPromise.catch(() => undefined);
    return runPromise;
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
};

type ChatTurnBounds = {
  abortController: AbortController; touch: () => void; release: () => void; restartClock: () => void;
  keepAlive: <T>(work: Promise<T>) => Promise<T>;
};

type ChatTurnRaceOptions<T> = {
  run: (bounds: ChatTurnBounds) => Promise<T>;
  turnTimeouts: ChatTurnTimeouts;
  logLabel: string;
};

export const raceChatTurnBounds = async <T>(opts: ChatTurnRaceOptions<T>): Promise<T> => {
  const abortController = new AbortController();
  const { deadline, clear, ...timers } = createChatTurnDeadline(
    opts.turnTimeouts, opts.logLabel, () => abortController.abort(),
  );
  const bounds = {
    abortController, release: clear, keepAlive: makeKeepAlive(timers.touch, opts.turnTimeouts.inactivityMs), ...timers,
  };
  try {
    return await Promise.race([startChatTurnRun(() => opts.run(bounds)), deadline]);
  } finally {
    clear();
  }
};
