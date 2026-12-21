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
  });
});
