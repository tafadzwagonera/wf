import {
  assertImplementationAccepted, warnIfImplementationIncomplete,
} from './completion-guard';
import * as logFileWriter from '../../common/logger/log-file-writer';
import { ExecutionError } from '../../common/errors/app.error';
import { resetStyleCheckInstallFailure, runStyleCheck } from '../../common/style-check/style-check-runner';
import type { CliPresenter } from '../../common/presentation/cli-presenter.service';
import * as routing from '../../integrations/ai/adapters/shared-routing';
import * as childProcess from 'node:child_process';

jest.mock('../../integrations/ai/adapters/shared-routing', () => ({
  ...jest.requireActual('../../integrations/ai/adapters/shared-routing'), listChangedFiles: jest.fn(),
}));
jest.mock('node:child_process', () => ({ ...jest.requireActual('node:child_process'), spawnSync: jest.fn() }));

describe('assertImplementationComplete', () => {
  beforeEach(() => {
    jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('accepts the style runner outcome for documentation changes', async () => {
    const mockDiscover = jest.mocked(routing.listChangedFiles).mockResolvedValue(new Set(['README.md']));
    const mockSpawn = jest.mocked(childProcess.spawnSync);
    const presenter = { progress: jest.fn(), outcome: jest.fn(), note: jest.fn() } as unknown as CliPresenter;
    const outcome = await runStyleCheck({ repoDir: '/repo', config: { enabled: true }, presenter });
    const result = { type: 'implementation' as const, hasChanges: true, branchName: null, verificationOutcomes: [outcome] };

    expect(mockDiscover).toHaveBeenCalledTimes(1);
    expect(mockDiscover.mock.calls[0][0]).toBe('/repo');
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ id: 'wf-style', status: 'passed', output: 'no changed source files' });
    expect(warnIfImplementationIncomplete(result)).toEqual([]);
  });

  it('rejects the style runner outcome when installation fails', async () => {
    resetStyleCheckInstallFailure();
    const mockDiscover = jest.mocked(routing.listChangedFiles).mockResolvedValue(new Set(['src/a.ts']));
    const mockExists = jest.spyOn(require('node:fs'), 'existsSync').mockImplementation(p => String(p) === '/repo/src/a.ts');
    const mockMkdir = jest.spyOn(require('node:fs'), 'mkdirSync').mockImplementation(() => undefined);
    const mockWrite = jest.spyOn(require('node:fs'), 'writeFileSync').mockImplementation(() => undefined);
    const mockRemove = jest.spyOn(require('node:fs'), 'rmSync').mockImplementation(() => undefined);
    const mockSpawn = jest.mocked(childProcess.spawnSync).mockReturnValue({ status: 1, stderr: 'offline' } as never);
    const presenter = { progress: jest.fn(), outcome: jest.fn(), note: jest.fn() } as unknown as CliPresenter;
    const outcome = await runStyleCheck({ repoDir: '/repo', config: { enabled: true }, presenter });
    const result = { type: 'implementation' as const, hasChanges: true, branchName: null, verificationOutcomes: [outcome] };

    expect(mockDiscover.mock.calls[0][0]).toBe('/repo');
    expect(mockExists.mock.calls[0][0]).toBe('/repo/src/a.ts');
    expect(mockMkdir).toHaveBeenCalled();
    expect(mockWrite).toHaveBeenCalled();
    expect(mockRemove).toHaveBeenCalled();
    expect(mockSpawn.mock.calls[0][1]).toEqual(['install']);
    expect(outcome).toMatchObject({ id: 'wf-style', status: 'skipped' });
    expect(warnIfImplementationIncomplete(result).join()).toContain('wf-style');
    resetStyleCheckInstallFailure();
  });

  it('rejects an unfinished assessment even when files changed', () => {
    const result = {
      type: 'implementation' as const,
      hasChanges: true,
      branchName: null,
      verificationOutcomes: [],
      stepVerification: {
        rounds: 1,
        done: 0,
        pending: 1,
        unverifiable: 0,
        suppressed: 0,
        assessments: [{ index: 2, status: 'not-done' as const, missing: 'missing implementation' }],
      },
    };

    expect(warnIfImplementationIncomplete(result).join()).toContain('step 3');
  });

  it('rejects unfinished assessments even when the pending count is zero', () => {
    const result = {
      type: 'implementation' as const, hasChanges: true, branchName: null, verificationOutcomes: [],
      stepVerification: {
        rounds: 1, done: 0, pending: 0, unverifiable: 0, suppressed: 1,
        assessments: [{ index: 4, status: 'partially-done' as const, missing: 'missing proof' }],
      },
    };

    expect(warnIfImplementationIncomplete(result).join()).toContain('step 5: missing proof');
  });

  it('names the pending count when no assessment is unfinished', () => {
    const result = {
      type: 'implementation' as const, hasChanges: true, branchName: null, verificationOutcomes: [],
      stepVerification: { rounds: 1, done: 1, pending: 2, unverifiable: 0, suppressed: 0, assessments: [] },
    };

    expect(warnIfImplementationIncomplete(result)).toEqual(['Implementation unfinished: 2 pending steps']);
  });

  it.each([
    ['an exhausted assessment', 'Assessment exhausted: assessor failed', ['Implementation unverified: step 2: Assessment exhausted: assessor failed']],
    ['a pull coverage-gap downgrade', 'Assessor did not inspect src/a.ts', []],
  ])('handles unverifiable steps from %s', (_label, missing, expected) => {
    const result = {
      type: 'implementation' as const, hasChanges: true, branchName: null, verificationOutcomes: [],
      stepVerification: {
        rounds: 1, done: 0, pending: 0, unverifiable: 1, suppressed: 0,
        assessments: [{ index: 1, status: 'unverifiable' as const, missing }],
      },
    };

    expect(warnIfImplementationIncomplete(result)).toEqual(expected);
  });

  it('accepts a final passing retry after an enforced failure', () => {
    const result = {
      type: 'implementation' as const, hasChanges: true, branchName: null,
      verificationOutcomes: [
        { id: 'test', command: 'yarn test', policy: 'enforced' as const, status: 'failed' as const },
        { id: 'test', command: 'yarn test', policy: 'enforced' as const, status: 'passed' as const },
      ],
    };

    expect(warnIfImplementationIncomplete(result)).toEqual([]);
  });

  it.each(['failed', 'skipped'] as const)('rejects the final %s enforced check', status => {
    const result = {
      type: 'implementation' as const, hasChanges: true, branchName: null,
      verificationOutcomes: [{ id: 'check-one', command: 'yarn test', policy: 'enforced' as const, status }],
    };

    expect(warnIfImplementationIncomplete(result).join()).toContain('check-one');
  });

  it('rejects a missing result for a requested implementation', () => {
    const options = {
      result: undefined,
      repository: 'repo-a',
      plan: { action: 'fix' as const, steps: [{ description: 'Implement the fix' }] },
      artifactPath: '/repo/plan.json',
    };

    expect(() => assertImplementationAccepted(options)).toThrow('repo-a');
  });

  it('warns instead of throwing for a no-change result that reports plan problems', () => {
    const result = {
      type: 'implementation' as const, hasChanges: false, branchName: null, verificationOutcomes: [],
      planProblems: [{ step: 3, reason: 'file is protected', instead: 'left unchanged' }],
    };

    expect(() => assertImplementationAccepted({ result })).not.toThrow();
    expect(warnIfImplementationIncomplete(result)).toEqual([
      'Implementation made no changes and reported plan problems — step 3: file is protected',
    ]);
  });

  describe('warnIfImplementationIncomplete', () => {
    it('returns and logs a warning for an unfinished step instead of throwing', () => {
      const mockAppend = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const result = {
        type: 'implementation' as const, hasChanges: true, branchName: null, verificationOutcomes: [],
        stepVerification: {
          rounds: 1, done: 0, pending: 1, unverifiable: 0, suppressed: 0,
          assessments: [{ index: 2, status: 'not-done' as const, missing: 'sentence not appended' }],
        },
      };

      const warnings = warnIfImplementationIncomplete(result);

      expect(warnings).toEqual(['Implementation unfinished: step 3: sentence not appended']);
      expect(mockAppend).toHaveBeenCalledWith('WARN', warnings[0], 'implement-completion');
    });

    it('returns a warning naming the enforced check that did not pass', () => {
      const mockAppend = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const result = {
        type: 'implementation' as const, hasChanges: true, branchName: null,
        verificationOutcomes: [{ id: 'doc-note', command: 'grep x', policy: 'enforced' as const, status: 'failed' as const }],
      };

      expect(warnIfImplementationIncomplete(result)).toEqual(['Implementation verification incomplete: doc-note']);
      expect(mockAppend).toHaveBeenCalledTimes(1);
    });

    it('returns nothing and logs nothing for a complete result', () => {
      const mockAppend = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const result = { type: 'implementation' as const, hasChanges: true, branchName: null, verificationOutcomes: [] };

      expect(warnIfImplementationIncomplete(result)).toEqual([]);
      expect(mockAppend).not.toHaveBeenCalled();
    });
  });

  describe('warnIfImplementationIncomplete unverified steps', () => {
    it('lists unverifiable steps as Implementation unverified', () => {
      const mockAppend = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const result = {
        type: 'implementation' as const, hasChanges: true, branchName: null, verificationOutcomes: [],
        stepVerification: {
          rounds: 0, done: 0, pending: 0, unverifiable: 1, suppressed: 0,
          assessments: [{ index: 1, status: 'unverifiable' as const, missing: 'Assessment exhausted: bad reply' }],
        },
      };

      const warnings = warnIfImplementationIncomplete(result);

      expect(warnings).toEqual(['Implementation unverified: step 2: Assessment exhausted: bad reply']);
      expect(mockAppend).toHaveBeenCalledTimes(1);
      expect(mockAppend.mock.calls[0]).toEqual([
        'WARN', 'Implementation unverified: step 2: Assessment exhausted: bad reply', 'implement-completion',
      ]);
    });

    it('lists unfinished and unverified steps together', () => {
      jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const result = {
        type: 'implementation' as const, hasChanges: true, branchName: null, verificationOutcomes: [],
        stepVerification: {
          rounds: 1, done: 0, pending: 1, unverifiable: 1, suppressed: 0,
          assessments: [
            { index: 0, status: 'not-done' as const, missing: 'not appended' },
            { index: 1, status: 'unverifiable' as const, missing: 'Assessment exhausted: no reply' },
          ],
        },
      };

      expect(warnIfImplementationIncomplete(result)).toEqual([
        'Implementation unfinished: step 1: not appended',
        'Implementation unverified: step 2: Assessment exhausted: no reply',
      ]);
    });
  });
});
