import { createStallTracker } from './stall-tracker';

describe('createStallTracker', () => {
  it('returns undefined while the window is not full', () => {
    const tracker = createStallTracker({ window: 3 });
    expect([5, 5].map(metric => tracker.record({ metric }))).toEqual([undefined, undefined]);
  });

  it('returns undefined when the full window improves', () => {
    const tracker = createStallTracker({ window: 3 });
    const verdicts = [5, 4, 3].map(metric => tracker.record({ metric }));
    expect(verdicts[2]).toBeUndefined();
  });

  it('returns window when the full window is flat', () => {
    const tracker = createStallTracker({ window: 3 });
    const verdicts = [2, 2, 2].map(metric => tracker.record({ metric }));
    expect(verdicts[2]).toBe('window');
  });

  it('returns window when the full window gets worse', () => {
    const tracker = createStallTracker({ window: 3 });
    const verdicts = [1, 2, 3].map(metric => tracker.record({ metric }));
    expect(verdicts[2]).toBe('window');
  });

  it('returns identical-snapshot when the same key is recorded twice in a row', () => {
    const tracker = createStallTracker({ window: 3 });
    expect(tracker.record({ metric: 2, snapshotKey: 'a' })).toBeUndefined();
    expect(tracker.record({ metric: 1, snapshotKey: 'a' })).toBe('identical-snapshot');
    expect(tracker.history).toEqual([2]);
  });

  it('does not match different keys', () => {
    const tracker = createStallTracker({ window: 3 });
    expect(tracker.record({ metric: 2, snapshotKey: 'a' })).toBeUndefined();
    expect(tracker.record({ metric: 1, snapshotKey: 'b' })).toBeUndefined();
    expect(tracker.history).toEqual([2, 1]);
  });

  it('never matches when the key is omitted', () => {
    const tracker = createStallTracker({ window: 3 });
    expect(tracker.record({ metric: 1 })).toBeUndefined();
    expect(tracker.record({ metric: 1 })).toBeUndefined();
  });

  it('remembers the key on an identical call', () => {
    const tracker = createStallTracker({ window: 3 });
    const verdicts = [1, 1, 1].map(metric => tracker.record({ metric, snapshotKey: 'a' }));
    expect(verdicts).toEqual([undefined, 'identical-snapshot', 'identical-snapshot']);
  });

  it('keeps only the last window metrics in history', () => {
    const tracker = createStallTracker({ window: 2 });
    for (const metric of [5, 4, 3]) tracker.record({ metric });
    expect(tracker.history).toEqual([4, 3]);
  });

  it('stalls on every record with a window of 1', () => {
    const tracker = createStallTracker({ window: 1 });
    expect(tracker.record({ metric: 3 })).toBe('window');
  });
});
