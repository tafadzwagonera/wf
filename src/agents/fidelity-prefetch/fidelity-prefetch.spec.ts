import { createFidelityPrefetch } from './fidelity-prefetch';
import { appendToLogFile } from '../../common/logger/log-file-writer';

jest.mock('../../common/logger/log-file-writer');

describe('fidelity-prefetch', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('createFidelityPrefetch', () => {
    it('reuses a started prefetch when the signature still matches', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({ getChangeSignature: mockGetChangeSignature, run: mockRun });

      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toEqual({ result: 'value' });
      expect(mockRun.mock.calls).toHaveLength(1);
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls.at(-1)).toEqual(['INFO', 'step-fidelity.prefetch reason=used', 'step-verification']);
    });

    it('discards the prefetch when the signature changed', async () => {
      const mockGetChangeSignature = jest.fn()
        .mockResolvedValueOnce('a')
        .mockResolvedValueOnce('b');
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({ getChangeSignature: mockGetChangeSignature, run: mockRun });

      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toBeUndefined();
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls.at(-1)).toEqual(['INFO', 'step-fidelity.prefetch reason=discarded-signature-changed', 'step-verification']);
    });

    it('treats a rejected prefetch as no prefetch', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockRejectedValue(new Error('run failed'));
      const prefetch = createFidelityPrefetch({ getChangeSignature: mockGetChangeSignature, run: mockRun });

      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toBeUndefined();
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls.some(call => call[0] === 'INFO' && call[1]?.includes('step-fidelity.prefetch reason=failed') && call[1]?.includes('run failed'))).toBe(true);
    });

    it('uses no prefetch when getChangeSignature throws', async () => {
      const mockGetChangeSignature = jest.fn().mockRejectedValue(new Error('git failed'));
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({ getChangeSignature: mockGetChangeSignature, run: mockRun });

      await prefetch.start();
      const result = await prefetch.take();

      expect(result).toBeUndefined();
      const logCalls = (appendToLogFile as jest.Mock).mock.calls;
      expect(logCalls.some(call => call[1]?.includes('step-fidelity.prefetch reason=failed'))).toBe(true);
    });

    it('returns undefined when take is called without start', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({ getChangeSignature: mockGetChangeSignature, run: mockRun });

      const result = await prefetch.take();

      expect(result).toBeUndefined();
      expect(mockRun.mock.calls).toHaveLength(0);
    });

    it('returns the stored result only once', async () => {
      const mockGetChangeSignature = jest.fn().mockResolvedValue('sig-1');
      const mockRun = jest.fn().mockResolvedValue({ result: 'value' });
      const prefetch = createFidelityPrefetch({ getChangeSignature: mockGetChangeSignature, run: mockRun });

      await prefetch.start();
      const result1 = await prefetch.take();
      const result2 = await prefetch.take();

      expect(result1).toEqual({ result: 'value' });
      expect(result2).toBeUndefined();
    });
  });
});
