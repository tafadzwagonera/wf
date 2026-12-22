import { createFidelityPrefetch } from './fidelity-prefetch';
import { appendToLogFile } from '../../common/logger/log-file-writer';

jest.mock('../../common/logger/log-file-writer');

describe('fidelity-prefetch', () => {
  beforeEach(() => {
    (appendToLogFile as jest.Mock).mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('createFidelityPrefetch', () => {
    it('skips the run when the signature still equals the baseline signature', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-baseline');
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toBeUndefined();
      expect(mockRun.mock.calls).toHaveLength(0);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual(['INFO', 'step-fidelity.prefetch reason=skipped-unchanged', 'step-verification']);
    });

    it('discards a pending run without awaiting it when the signature changed', async () => {
      const mockGetChangeSignature = jest.fn()
        .mockResolvedValueOnce('sig-a')
        .mockResolvedValueOnce('sig-b');
      const mockRun = jest.fn().mockReturnValue(new Promise(() => {}));
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toBeUndefined();
      expect(mockRun.mock.calls).toHaveLength(1);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual(['INFO', 'step-fidelity.prefetch reason=discarded-signature-changed', 'step-verification']);
    });

    it('reuses a started prefetch when the signature still matches', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toEqual({ result: 'value' });
      expect(mockRun.mock.calls).toHaveLength(1);
      expect((appendToLogFile as jest.Mock).mock.calls.length).toBeGreaterThan(0);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls.at(-1)).toEqual(['INFO', 'step-fidelity.prefetch reason=used', 'step-verification']);
    });

    it('discards the prefetch when the signature changed', async () => {
      const mockGetChangeSignature = jest.fn()
        .mockResolvedValueOnce('a')
        .mockResolvedValueOnce('b');
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toBeUndefined();
      expect(mockRun.mock.calls).toHaveLength(1);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls.at(-1)).toEqual(['INFO', 'step-fidelity.prefetch reason=discarded-signature-changed', 'step-verification']);
    });

    it('treats a rejected prefetch as no prefetch', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockRejectedValue(new Error('run failed'));
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toBeUndefined();
      expect(mockRun.mock.calls).toHaveLength(1);
      expect((appendToLogFile as jest.Mock).mock.calls.length).toBeGreaterThan(0);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      const failedCall = logCalls.find(call => call[0] === 'INFO' && call[1]?.includes('step-fidelity.prefetch reason=failed'));
      expect(failedCall).toBeDefined();
      expect(failedCall?.[1]).toContain('error=run failed');
      expect(failedCall?.[2]).toBe('step-verification');
    });

    it('uses no prefetch when getChangeSignature throws', async () => {
      const mockGetChangeSignature = jest.fn().mockRejectedValue(new Error('git failed'));
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toBeUndefined();
      expect(mockRun.mock.calls).toHaveLength(0);
      expect((appendToLogFile as jest.Mock).mock.calls.length).toBeGreaterThan(0);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      const failedCall = logCalls.find(call => call[0] === 'INFO' && call[1]?.includes('step-fidelity.prefetch reason=failed'));
      expect(failedCall).toBeDefined();
      expect(failedCall?.[2]).toBe('step-verification');
    });

    it('returns undefined when take is called without start', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      const result = await prefetch.take();

      expect(result).toBeUndefined();
      expect(mockRun.mock.calls).toHaveLength(0);
      expect(mockGetChangeSignature.mock.calls).toHaveLength(0);
    });

    it('returns the stored result only once', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      await prefetch.start();
      const result1 = await prefetch.take();
      const result2 = await prefetch.take();

      expect(result1).toEqual({ result: 'value' });
      expect(result2).toBeUndefined();
      expect(mockRun.mock.calls).toHaveLength(1);
      expect((appendToLogFile as jest.Mock).mock.calls.length).toBeGreaterThan(0);
    });

    it('keeps the pending prefetch when start is called again with an unchanged signature', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('a');
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      await prefetch.start();
      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toEqual({ result: 'value' });
      expect(mockRun.mock.calls).toHaveLength(1);
    });

    it('replaces the pending prefetch and logs superseded when the signature changed', async () => {
      const mockGetChangeSignature = jest.fn()
        .mockResolvedValueOnce('a')
        .mockResolvedValueOnce('b')
        .mockResolvedValueOnce('b');
      const mockRun = jest.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('second');
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      await prefetch.start();
      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toBe('second');
      expect(mockRun.mock.calls).toHaveLength(2);
      expect((appendToLogFile as jest.Mock).mock.calls).toContainEqual([
        'INFO',
        'step-fidelity.prefetch reason=superseded',
        'step-verification',
      ]);
    });

    it('keeps the pending prefetch when a later start fails to read the signature', async () => {
      const mockGetChangeSignature = jest.fn()
        .mockResolvedValueOnce('sig-1')
        .mockRejectedValueOnce(new Error('git failed'))
        .mockResolvedValueOnce('sig-1');
      const mockRun = jest.fn().mockResolvedValue('first');
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'base',
      });

      await prefetch.start();
      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toBe('first');
      expect(mockRun.mock.calls).toHaveLength(1);
      expect(mockRun.mock.calls[0]).toEqual([]);
      expect(mockGetChangeSignature.mock.calls).toHaveLength(3);
      expect(mockGetChangeSignature.mock.calls[2]).toEqual([]);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual(['INFO', 'step-fidelity.prefetch reason=used', 'step-verification']);
      expect(logCalls).not.toContainEqual(['INFO', 'step-fidelity.prefetch reason=unavailable', 'step-verification']);
    });

    it('keeps the taken state when a start after take fails to read the signature', async () => {
      const mockGetChangeSignature = jest.fn()
        .mockResolvedValueOnce('sig-1')
        .mockResolvedValueOnce('sig-1')
        .mockRejectedValueOnce(new Error('git failed'));
      const mockRun = jest.fn().mockResolvedValue('first');
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'base',
      });

      await prefetch.start();
      await prefetch.take();
      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toBeUndefined();
      expect(mockRun.mock.calls).toHaveLength(1);
      expect(mockRun.mock.calls[0]).toEqual([]);
      expect(mockGetChangeSignature.mock.calls).toHaveLength(3);
      expect(mockGetChangeSignature.mock.calls[2]).toEqual([]);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual(['INFO', 'step-fidelity.prefetch reason=already-taken', 'step-verification']);
      expect(logCalls).not.toContainEqual(['INFO', 'step-fidelity.prefetch reason=unavailable', 'step-verification']);
    });

    it('logs start-requested then started when start sees a changed signature', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      await prefetch.start();

      expect(mockGetChangeSignature.mock.calls).toHaveLength(1);
      expect(mockGetChangeSignature.mock.calls[0]).toEqual([]);
      expect(mockRun.mock.calls).toHaveLength(1);
      expect(mockRun.mock.calls[0]).toEqual([]);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual(['INFO', 'step-fidelity.prefetch reason=start-requested', 'step-verification']);
      expect(logCalls).toContainEqual(['INFO', 'step-fidelity.prefetch reason=started', 'step-verification']);
      const messages = logCalls.map(call => call[1] as string);
      expect(messages.indexOf('step-fidelity.prefetch reason=start-requested'))
        .toBeLessThan(messages.indexOf('step-fidelity.prefetch reason=started'));
    });

    it('logs unavailable and resolves undefined when take is called without start', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      const result = await prefetch.take();

      expect(result).toBeUndefined();
      expect(mockRun.mock.calls).toHaveLength(0);
      expect(mockGetChangeSignature.mock.calls).toHaveLength(0);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual(['INFO', 'step-fidelity.prefetch reason=unavailable', 'step-verification']);
    });

    it('rejects start when run throws synchronously', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockImplementation(() => {
        throw new Error('sync boom');
      });
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      await expect(prefetch.start()).rejects.toThrow('sync boom');

      expect(mockRun.mock.calls).toHaveLength(1);
      expect(mockRun.mock.calls[0]).toEqual([]);
      expect(mockGetChangeSignature.mock.calls).toHaveLength(1);
      expect(mockGetChangeSignature.mock.calls[0]).toEqual([]);
    });

    it('does not log reason=used after a failed run', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-a');
      const mockRun = jest.fn().mockRejectedValue(new Error('boom'));
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toBeUndefined();
      expect(mockRun.mock.calls).toHaveLength(1);
      const messages = (appendToLogFile as jest.Mock).mock.calls.map(call => call[1] as string);
      expect(messages.filter(message => message.includes('reason=failed error=boom'))).toHaveLength(1);
      expect(messages.filter(message => message.includes('reason=used'))).toHaveLength(0);
    });

    it('take waits for a pending start before checking for a stored run', async () => {
      let resolveSig: (value: string) => void = () => undefined;
      const deferredSig = new Promise<string>(resolve => {
        resolveSig = resolve;
      });
      const mockGetChangeSignature = jest.fn()
        .mockReturnValueOnce(deferredSig)
        .mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      const startPromise = prefetch.start();
      const takePromise = prefetch.take();
      resolveSig('sig-1');
      await startPromise;
      const result = await takePromise;

      expect(result).toEqual({ result: 'value' });
      expect(mockRun.mock.calls).toHaveLength(1);
      expect(mockGetChangeSignature.mock.calls).toHaveLength(2);
      expect(mockGetChangeSignature.mock.calls[0]).toEqual([]);
      expect(mockGetChangeSignature.mock.calls[1]).toEqual([]);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual(['INFO', 'step-fidelity.prefetch reason=used', 'step-verification']);
      expect(logCalls).not.toContainEqual(['INFO', 'step-fidelity.prefetch reason=unavailable', 'step-verification']);
    });

    it('take resolves undefined after a rejected start', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockImplementation(() => {
        throw new Error('sync boom');
      });
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      await expect(prefetch.start()).rejects.toThrow('sync boom');
      const result = await prefetch.take();

      expect(result).toBeUndefined();
      expect(mockGetChangeSignature.mock.calls).toHaveLength(1);
      expect(mockGetChangeSignature.mock.calls[0]).toEqual([]);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual(['INFO', 'step-fidelity.prefetch reason=unavailable', 'step-verification']);
    });

    it('logs already-taken when take is called after the prefetch was consumed', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'sig-baseline',
      });

      await prefetch.start();
      const first = await prefetch.take();
      const second = await prefetch.take();

      expect(first).toEqual({ result: 'value' });
      expect(second).toBeUndefined();
      expect(mockRun.mock.calls).toHaveLength(1);
      expect(mockRun.mock.calls[0]).toEqual([]);
      expect(mockGetChangeSignature.mock.calls[0]).toEqual([]);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual(['INFO', 'step-fidelity.prefetch reason=already-taken', 'step-verification']);
      expect(logCalls).not.toContainEqual(['INFO', 'step-fidelity.prefetch reason=unavailable', 'step-verification']);
    });

    it('waits for every overlapping start before taking', async () => {
      let resolveFirst: (value: string) => void = () => undefined;
      const firstSignature = new Promise<string>(resolve => {
        resolveFirst = resolve;
      });
      const mockGetChangeSignature = jest.fn()
        .mockReturnValueOnce(firstSignature)
        .mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockResolvedValue('first');
      const prefetch = createFidelityPrefetch({
        getChangeSignature: mockGetChangeSignature,
        run: mockRun,
        baselineSignature: 'base',
      });

      const firstStart = prefetch.start();
      const secondStart = prefetch.start();
      const taken = prefetch.take();
      await new Promise(resolve => setImmediate(resolve));
      resolveFirst('sig-1');
      await new Promise(resolve => setImmediate(resolve));
      await Promise.all([firstStart, secondStart, taken]);

      const result = await taken;
      expect(result).toBe('first');
      expect(mockRun.mock.calls).toHaveLength(1);
      expect(mockGetChangeSignature.mock.calls).toHaveLength(3);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls).toContainEqual(['INFO', 'step-fidelity.prefetch reason=used', 'step-verification']);
      const startedCalls = logCalls.filter(call => call[1] === 'step-fidelity.prefetch reason=started');
      expect(startedCalls).toHaveLength(1);
    });
  });
});
