import * as os from 'node:os';
import { appendToLogFile } from '../../../../common/logger/log-file-writer';
import { createVerificationSkipCache } from './verification-skip';
import type { VerificationOutcome } from '../../../../common/types/agent.schema';

jest.mock('../../../../common/logger/log-file-writer');

describe('verification skip cache', () => {
  afterEach(() => jest.restoreAllMocks());

  describe('tryReuse and remember', () => {
    it('reuses outcomes when the signature is unchanged', async () => {
      const getChangeSignature = jest.fn().mockResolvedValue('sig-a');
      const cache = createVerificationSkipCache({ getChangeSignature });
      const repoDir = os.tmpdir();
      const scriptIds = ['lint'] as const;
      const passedOutcome: VerificationOutcome = {
        id: 'lint',
        command: 'yarn eslint',
        policy: 'enforced',
        status: 'passed',
      };

      await cache.remember({ repoDir, scriptIds, outcomes: [passedOutcome] });
      expect(getChangeSignature.mock.calls).toHaveLength(1);

      getChangeSignature.mockClear();
      const reused = await cache.tryReuse({ repoDir, scriptIds });

      expect(reused).toEqual([passedOutcome]);
      expect(getChangeSignature.mock.calls).toHaveLength(1);
    });

    it('does not reuse after a file changed', async () => {
      const getChangeSignature = jest.fn();
      getChangeSignature.mockResolvedValueOnce('sig-a').mockResolvedValueOnce('sig-b');
      const cache = createVerificationSkipCache({ getChangeSignature });
      const repoDir = os.tmpdir();
      const scriptIds = ['lint'] as const;
      const passedOutcome: VerificationOutcome = {
        id: 'lint',
        command: 'yarn eslint',
        policy: 'enforced',
        status: 'passed',
      };

      await cache.remember({ repoDir, scriptIds, outcomes: [passedOutcome] });
      const reused = await cache.tryReuse({ repoDir, scriptIds });

      expect(reused).toBeUndefined();
      expect(getChangeSignature.mock.calls).toHaveLength(2);
    });

    it('remembers nothing after a failed pass', async () => {
      const getChangeSignature = jest.fn().mockResolvedValue('sig-a');
      const cache = createVerificationSkipCache({ getChangeSignature });
      const repoDir = os.tmpdir();
      const scriptIds = ['lint'] as const;
      const failedOutcome: VerificationOutcome = {
        id: 'lint',
        command: 'yarn eslint',
        policy: 'enforced',
        status: 'failed',
      };

      await cache.remember({ repoDir, scriptIds, outcomes: [failedOutcome] });
      expect(getChangeSignature.mock.calls).toHaveLength(0);

      getChangeSignature.mockClear();
      const reused = await cache.tryReuse({ repoDir, scriptIds });

      expect(reused).toBeUndefined();
      expect(getChangeSignature.mock.calls).toHaveLength(0);
    });

    it('remembers nothing when an enforced step was skipped', async () => {
      const getChangeSignature = jest.fn().mockResolvedValue('sig-a');
      const cache = createVerificationSkipCache({ getChangeSignature });
      const repoDir = os.tmpdir();
      const scriptIds = ['lint'] as const;
      const skippedOutcome: VerificationOutcome = {
        id: 'lint',
        command: 'yarn eslint',
        policy: 'enforced',
        status: 'skipped',
      };

      await cache.remember({ repoDir, scriptIds, outcomes: [skippedOutcome] });
      expect(getChangeSignature.mock.calls).toHaveLength(0);

      getChangeSignature.mockClear();
      const reused = await cache.tryReuse({ repoDir, scriptIds });

      expect(reused).toBeUndefined();
      expect(getChangeSignature.mock.calls).toHaveLength(0);
    });

    it('remembers nothing when a best_effort step was interrupted', async () => {
      const getChangeSignature = jest.fn().mockResolvedValue('sig-a');
      const cache = createVerificationSkipCache({ getChangeSignature });
      const repoDir = os.tmpdir();
      const scriptIds = ['lint', 'test'] as const;
      const passedOutcome: VerificationOutcome = {
        id: 'lint',
        command: 'yarn eslint',
        policy: 'enforced',
        status: 'passed',
      };
      const interruptedOutcome: VerificationOutcome = {
        id: 'test',
        command: 'yarn test',
        policy: 'best_effort',
        status: 'interrupted',
      };

      await cache.remember({ repoDir, scriptIds, outcomes: [passedOutcome, interruptedOutcome] });
      expect(getChangeSignature.mock.calls).toHaveLength(0);

      const reused = await cache.tryReuse({ repoDir, scriptIds });

      expect(reused).toBeUndefined();
      expect(getChangeSignature.mock.calls).toHaveLength(0);
    });

    it('does not reuse when script ids differ', async () => {
      const getChangeSignature = jest.fn().mockResolvedValue('sig-a');
      const cache = createVerificationSkipCache({ getChangeSignature });
      const repoDir = os.tmpdir();
      const passedOutcome: VerificationOutcome = {
        id: 'lint',
        command: 'yarn eslint',
        policy: 'enforced',
        status: 'passed',
      };

      await cache.remember({ repoDir, scriptIds: ['lint'] as const, outcomes: [passedOutcome] });
      expect(getChangeSignature.mock.calls).toHaveLength(1);

      getChangeSignature.mockClear();
      const reused = await cache.tryReuse({ repoDir, scriptIds: ['lint', 'test'] as const });

      expect(reused).toBeUndefined();
      expect(getChangeSignature.mock.calls).toHaveLength(0);
    });

    it('does not reuse when getChangeSignature throws', async () => {
      const getChangeSignature = jest.fn();
      getChangeSignature.mockResolvedValueOnce('sig-a').mockRejectedValueOnce(new Error('git failed'));
      const cache = createVerificationSkipCache({ getChangeSignature });
      const repoDir = os.tmpdir();
      const scriptIds = ['lint'] as const;
      const passedOutcome: VerificationOutcome = {
        id: 'lint',
        command: 'yarn eslint',
        policy: 'enforced',
        status: 'passed',
      };

      await cache.remember({ repoDir, scriptIds, outcomes: [passedOutcome] });
      expect(getChangeSignature.mock.calls).toHaveLength(1);

      const reused = await cache.tryReuse({ repoDir, scriptIds });

      expect(reused).toBeUndefined();
      expect(getChangeSignature.mock.calls).toHaveLength(2);
    });

    it('remembers nothing when getChangeSignature throws during remember', async () => {
      const getChangeSignature = jest.fn().mockRejectedValueOnce(new Error('git failed'));
      const cache = createVerificationSkipCache({ getChangeSignature });
      const repoDir = os.tmpdir();
      const scriptIds = ['lint'] as const;
      const passedOutcome: VerificationOutcome = {
        id: 'lint',
        command: 'yarn eslint',
        policy: 'enforced',
        status: 'passed',
      };

      await cache.remember({ repoDir, scriptIds, outcomes: [passedOutcome] });
      expect(getChangeSignature.mock.calls).toHaveLength(1);

      getChangeSignature.mockClear();
      const reused = await cache.tryReuse({ repoDir, scriptIds });

      expect(reused).toBeUndefined();
      expect(getChangeSignature.mock.calls).toHaveLength(0);
    });
  });

  describe('miss logging', () => {
    const outcome: VerificationOutcome = { id: 'lint', command: 'yarn eslint', policy: 'enforced', status: 'passed' };

    it('logs signature-changed when the tree differs', async () => {
      const getChangeSignature = jest.fn().mockResolvedValueOnce('sig-a').mockResolvedValueOnce('sig-b');
      const cache = createVerificationSkipCache({ getChangeSignature });
      await cache.remember({ repoDir: '/r', scriptIds: ['lint'], outcomes: [outcome] });

      await cache.tryReuse({ repoDir: '/r', scriptIds: ['lint'] });

      expect(appendToLogFile).toHaveBeenCalledWith(
        'DEBUG',
        'verification.skip-cache.miss reason=signature-changed',
        'verification',
      );
    });

    it('logs no-green-pass before anything is remembered', async () => {
      const cache = createVerificationSkipCache({ getChangeSignature: jest.fn() });

      await cache.tryReuse({ repoDir: '/r', scriptIds: ['lint'] });

      expect(appendToLogFile).toHaveBeenCalledWith(
        'DEBUG',
        'verification.skip-cache.miss reason=no-green-pass',
        'verification',
      );
    });

    it('logs not-remembered after a failed pass', async () => {
      const cache = createVerificationSkipCache({ getChangeSignature: jest.fn() });

      await cache.remember({ repoDir: '/r', scriptIds: ['lint'], outcomes: [{ ...outcome, status: 'failed' }] });

      expect(appendToLogFile).toHaveBeenCalledWith(
        'DEBUG',
        'verification.skip-cache.not-remembered reason=pass-not-green',
        'verification',
      );
    });
  });
});
