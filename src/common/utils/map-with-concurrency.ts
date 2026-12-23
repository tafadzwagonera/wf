import { ValidationError } from '../errors/app.error';

export const assertValidConcurrencyLimit = (limit: number): void => {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new ValidationError(`Concurrency limit must be a positive integer, got ${limit}`);
  }
};

const createWorker = <T, R>(items: readonly T[], results: R[], fn: (item: T) => Promise<R>) => {
  let next = 0;
  return async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]);
    }
  };
};

export const mapWithConcurrency = async <T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> => {
  assertValidConcurrencyLimit(limit);
  const results: R[] = new Array(items.length);
  const worker = createWorker(items, results, fn);
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  return Promise.all(workers).then(() => results);
};
