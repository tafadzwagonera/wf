import { ValidationError } from '../errors/app.error';
import { assertValidConcurrencyLimit, mapWithConcurrency } from './map-with-concurrency';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

const createDeferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

describe('assertValidConcurrencyLimit', () => {
  it.each([0, -1, 1.5])('throws a ValidationError for %p', limit => {
    expect(() => assertValidConcurrencyLimit(limit)).toThrow(ValidationError);
  });

  it('names the rejected value in the message', () => {
    expect(() => assertValidConcurrencyLimit(0)).toThrow('got 0');
  });

  it.each([1, 4])('returns undefined for %p', limit => {
    expect(assertValidConcurrencyLimit(limit)).toBeUndefined();
  });
});

describe('mapWithConcurrency', () => {
  afterEach(() => jest.restoreAllMocks());

  it('never has more than `limit` calls in flight', async () => {
    const deferreds = [0, 1, 2, 3, 4].map(() => createDeferred<number>());
    let inFlight = 0;
    let peak = 0;
    const mockFn = jest.fn(async (item: number) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      const value = await deferreds[item].promise;
      inFlight -= 1;
      return value;
    });

    const pending = mapWithConcurrency([0, 1, 2, 3, 4], 2, mockFn);
    for (const [i, d] of deferreds.entries()) {
      await flush();
      d.resolve(i);
    }
    await pending;

    expect(mockFn).toHaveBeenCalledTimes(5);
    expect(mockFn.mock.calls.map(call => call[0]).sort()).toEqual([0, 1, 2, 3, 4]);
    expect(peak).toBe(2);
  });

  it('returns results in input order when later items resolve first', async () => {
    const deferreds = [0, 1, 2].map(() => createDeferred<string>());
    const mockFn = jest.fn((item: number) => deferreds[item].promise);

    const pending = mapWithConcurrency([0, 1, 2], 3, mockFn);
    await flush();
    deferreds[2].resolve('c');
    deferreds[1].resolve('b');
    deferreds[0].resolve('a');

    await expect(pending).resolves.toEqual(['a', 'b', 'c']);
    expect(mockFn).toHaveBeenCalledTimes(3);
    expect(mockFn.mock.calls.map(call => call[0])).toEqual([0, 1, 2]);
  });

  it('resolves an empty array without calling fn', async () => {
    const mockFn = jest.fn(async (item: number) => item);

    await expect(mapWithConcurrency([], 2, mockFn)).resolves.toEqual([]);

    expect(mockFn).not.toHaveBeenCalled();
    expect(mockFn.mock.calls).toEqual([]);
  });

  it('calls fn once per item when the limit exceeds the item count', async () => {
    const mockFn = jest.fn(async (item: number) => item * 2);

    const result = await mapWithConcurrency([1, 2, 3], 10, mockFn);

    expect(result).toEqual([2, 4, 6]);
    expect(mockFn).toHaveBeenCalledTimes(3);
    expect(mockFn.mock.calls.map(call => call[0])).toEqual([1, 2, 3]);
  });

  it.each([0, 1.5, -1])('rejects limit %p with a ValidationError', async limit => {
    const mockFn = jest.fn(async (item: number) => item);

    await expect(mapWithConcurrency([1], limit, mockFn)).rejects.toBeInstanceOf(ValidationError);

    expect(mockFn).not.toHaveBeenCalled();
    expect(mockFn.mock.calls).toEqual([]);
  });

  it('rejects with the error thrown by fn', async () => {
    const boom = new Error('boom');
    const deferreds = [0, 1, 2].map(() => createDeferred<number>());
    const mockFn = jest.fn((item: number) => deferreds[item].promise);

    const pending = mapWithConcurrency([0, 1, 2], 2, mockFn);
    await flush();
    deferreds[1].reject(boom);

    await expect(pending).rejects.toBe(boom);
    expect(mockFn).toHaveBeenCalledTimes(2);
    expect(mockFn.mock.calls.map(call => call[0])).toEqual([0, 1]);
  });

  it('does not start item 2 before item 1 settles when limit is 1', async () => {
    const deferreds = [0, 1].map(() => createDeferred<number>());
    const mockFn = jest.fn((item: number) => deferreds[item].promise);

    const pending = mapWithConcurrency([0, 1], 1, mockFn);
    await flush();
    expect(mockFn).toHaveBeenCalledTimes(1);
    expect(mockFn.mock.calls[0][0]).toBe(0);

    deferreds[0].resolve(10);
    await flush();
    expect(mockFn).toHaveBeenCalledTimes(2);
    expect(mockFn.mock.calls[1][0]).toBe(1);

    deferreds[1].resolve(11);
    await expect(pending).resolves.toEqual([10, 11]);
  });
});
