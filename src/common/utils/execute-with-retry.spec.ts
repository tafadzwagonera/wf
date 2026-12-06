import { AppError } from '../errors/app.error';
import type { CliPresenter } from '../presentation/cli-presenter.service';
import { executeWithRetry } from './execute-with-retry';

describe('executeWithRetry', () => {
  afterEach(() => jest.restoreAllMocks());

  it('retries a recoverable failure until the operation succeeds', async () => {
    jest.useFakeTimers();
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    let attempts = 0;

    const promise = executeWithRetry(async () => {
      attempts += 1;
      if (attempts < 3) {
        throw new AppError('EXECUTION_ERROR', 'temporary failure', null, true);
      }
      return 'done';
    }, 3, 10);

    await jest.runAllTimersAsync();

    await expect(promise).resolves.toBe('done');
    expect(attempts).toBe(3);
    expect(consoleLogSpy).toHaveBeenCalledTimes(2);
  });

  it('throws a non-recoverable AppError without retrying', async () => {
    jest.useFakeTimers();
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = new AppError('EXECUTION_ERROR', 'fatal failure', null, false);
    let attempts = 0;

    await expect(executeWithRetry(async () => {
      attempts += 1;
      throw error;
    }, 3, 10)).rejects.toBe(error);

    expect(attempts).toBe(1);
    expect(consoleLogSpy).not.toHaveBeenCalled();
  });

  it('reports each retry through the injected presenter', async () => {
    jest.useFakeTimers();
    const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const mockPresenter = { note: jest.fn() };
    let attempts = 0;

    const promise = executeWithRetry(async () => {
      attempts += 1;
      if (attempts < 3) throw new AppError('EXECUTION_ERROR', 'temporary failure', null, true);
      return 'done';
    }, 3, 1, mockPresenter as unknown as CliPresenter);

    await jest.runAllTimersAsync();

    await expect(promise).resolves.toBe('done');
    expect(mockPresenter.note.mock.calls).toEqual([
      ['warning', expect.stringContaining('Attempt 1 failed. Retrying in 1ms'), 0],
      ['warning', expect.stringContaining('Attempt 2 failed. Retrying in 2ms'), 0],
    ]);
    expect(consoleLogSpy).not.toHaveBeenCalled();
  });
});
