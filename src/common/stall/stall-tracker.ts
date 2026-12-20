export const DEFAULT_STALL_WINDOW = 3;

export type StallVerdict = 'identical-snapshot' | 'window';

export interface StallSample {
  metric: number;
  snapshotKey?: string;
}

export interface StallTracker {
  record(sample: StallSample): StallVerdict | undefined;
  readonly history: readonly number[];
}

export const createStallTracker = ({ window }: { window: number }): StallTracker => {
  const history: number[] = [];
  let previousKey: string | undefined;
  return {
    history,
    record({ metric, snapshotKey }) {
      const repeated = snapshotKey !== undefined && snapshotKey === previousKey;
      previousKey = snapshotKey;
      if (repeated) return 'identical-snapshot';
      history.push(metric);
      if (history.length > window) history.shift();
      return history.length === window && history[window - 1] >= history[0] ? 'window' : undefined;
    },
  };
};
