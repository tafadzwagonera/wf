import { Test } from '@nestjs/testing';
import { StepSpecFidelityService, buildSpecFidelityPrompt } from './step-spec-fidelity.service';
import type { StepSpecFidelityRunParams } from './step-spec-fidelity.service';
import * as evidenceBudget from './plan-step-evidence-budget';
import type { EvidenceSection } from './plan-step-evidence-budget';
import { stripRepoNamePrefix } from './plan-step-verification.service';
import { AiService } from '../integrations/ai/ai.service';
import { GitService } from '../integrations/git/git.service';
import { stepFidelityResponseJsonSchema } from '../common/types/step-spec-fidelity.schema';
import { collectUntrackedFiles } from './untracked-files';

jest.mock('../common/logger/log-file-writer', () => ({ appendToLogFile: jest.fn() }));
jest.mock('./untracked-files', () => ({ collectUntrackedFiles: jest.fn() }));

const mockCollectUntrackedFiles = collectUntrackedFiles as jest.MockedFunction<typeof collectUntrackedFiles>;

const MOCK_DIFF = 'diff --git a/src/foo.ts b/src/foo.ts\n+const x = 1;';

describe('StepSpecFidelityService', () => {
  let service: StepSpecFidelityService;
  let mockAiExecute: jest.Mock;
  let mockGitService: { getDiffFromRef: jest.Mock };

  beforeEach(async () => {
    mockAiExecute = jest.fn();
    mockCollectUntrackedFiles.mockResolvedValue([]);
    mockGitService = { getDiffFromRef: jest.fn().mockResolvedValue(MOCK_DIFF) };
    const module = await Test.createTestingModule({
      providers: [
        StepSpecFidelityService,
        { provide: AiService, useValue: { execute: mockAiExecute } },
        { provide: GitService, useValue: mockGitService },
      ],
    }).compile();
    service = module.get(StepSpecFidelityService);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('run()', () => {
    it('returns empty findings with no failure when diff is whitespace only', async () => {
      const result = await service.run({ stepText: 'step', diff: '   ' });
      expect(result).toEqual({ findings: [], claimCount: 0 });
      expect(mockAiExecute).not.toHaveBeenCalled();
    });

    it('calls aiService.execute with stage implement and structured output schema', async () => {
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      await service.run({ stepText: 'step', diff: MOCK_DIFF });
      expect(mockAiExecute).toHaveBeenCalledWith(
        expect.objectContaining({
          stage: 'implement',
          structuredOutput: { name: 'step_spec_fidelity', schema: stepFidelityResponseJsonSchema },
        }),
      );
    });

    it('puts the intent and downgrade rule in the prompt sent to the AI adapter', async () => {
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      const compliantDiff = 'diff --git a/src/m.ts b/src/m.ts\n+export const re = /\\.(?:vue)$/;';
      await service.run({ stepText: 'use /\\.vue$/ regex', diff: compliantDiff, intent: 'match only vue files' });
      expect(mockAiExecute).toHaveBeenCalledTimes(1);
      const prompt = mockAiExecute.mock.calls[0][0].prompt as string;
      expect(prompt).toContain('match only vue files');
      expect(prompt).toContain(
        'When the diff satisfies that intent, a literal that differs from the diff is a "warning", not an "error".'
      );
    });

    it('returns findings on a valid response with no failure', async () => {
      mockAiExecute.mockResolvedValue({
        content: '{"findings":[{"severity":"error","claim":"uses X","deviation":"diff shows Y"}]}',
      });
      const result = await service.run({ stepText: 'step', diff: MOCK_DIFF });
      expect(result.findings).toEqual([{ severity: 'error', claim: 'uses X', deviation: 'diff shows Y' }]);
      expect(result.failure).toBeUndefined();
    });

    it('returns a response failure when the AI response is not parseable JSON', async () => {
      mockAiExecute.mockResolvedValue({ content: 'not-json' });
      const result = await service.run({ stepText: 'step', diff: MOCK_DIFF });
      expect(result.findings).toEqual([]);
      expect(result.failure?.category).toBe('response');
      expect(typeof result.failure?.cause).toBe('string');
    });

    it('returns a response failure when a finding is missing a required property', async () => {
      mockAiExecute.mockResolvedValue({
        content: '{"findings":[{"severity":"error","claim":"x"}]}',
      });
      const result = await service.run({ stepText: 'step', diff: MOCK_DIFF });
      expect(result.findings).toEqual([]);
      expect(result.failure?.category).toBe('response');
    });

    it('returns a provider failure when aiService.execute rejects', async () => {
      mockAiExecute.mockRejectedValue(new Error('rate-limit'));
      const result = await service.run({ stepText: 'step', diff: MOCK_DIFF });
      expect(result.findings).toEqual([]);
      expect(result.failure?.category).toBe('provider');
      expect(result.failure?.cause).toContain('rate-limit');
    });

    it('passes provider and model to aiService.execute when set in params', async () => {
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      await service.run({ stepText: 'step', diff: MOCK_DIFF, provider: 'openai', model: 'gpt-5.6-terra' });
      expect(mockAiExecute).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'openai', model: 'gpt-5.6-terra' }),
      );
    });

    it('omits provider and model keys from aiService.execute when not set in params', async () => {
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      await service.run({ stepText: 'step', diff: MOCK_DIFF });
      const call = mockAiExecute.mock.calls[0][0];
      expect(call).not.toHaveProperty('provider');
      expect(call).not.toHaveProperty('model');
    });

    it('passes backend to aiService.execute when set in params', async () => {
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      await service.run({ stepText: 'step', diff: MOCK_DIFF, backend: 'cli' });
      expect(mockAiExecute).toHaveBeenCalledWith(
        expect.objectContaining({ backend: 'cli' }),
      );
    });

    it('omits backend key from aiService.execute when not set in params', async () => {
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      await service.run({ stepText: 'step', diff: MOCK_DIFF });
      const call = mockAiExecute.mock.calls[0][0];
      expect(call).not.toHaveProperty('backend');
    });
  });

  describe('claimCount', () => {
    const steps = [{ index: 0, text: 'Update src/a.ts' }];
    const verifyOne = () => service.verifyAll(steps, '/repo', { baseRef: 'base', concurrency: 1 });

    it.each([
      ['two claims were checked', '{"claimCount":2,"findings":[]}', []],
      ['zero claims were checked', '{"claimCount":0,"findings":[]}', [0]],
      ['the count is missing', '{"findings":[]}', [0]],
    ])('reports unchecked steps when %s', async (_name, content, expected) => {
      mockAiExecute.mockResolvedValue({ content });
      const result = await verifyOne();
      expect(mockAiExecute).toHaveBeenCalledTimes(1);
      const call = mockAiExecute.mock.calls[0][0];
      expect(call.prompt).toContain('claimCount');
      expect(call.structuredOutput.schema.required).toContain('claimCount');
      expect(result.uncheckedStepIndices).toEqual(expected);
      expect(result.failures).toEqual([]);
    });

    it('reports the step as unchecked without calling the AI when the diff is empty', async () => {
      mockGitService.getDiffFromRef.mockResolvedValue('');
      const result = await verifyOne();
      expect(mockGitService.getDiffFromRef).toHaveBeenCalledTimes(1);
      expect(result.uncheckedStepIndices).toEqual([0]);
      expect(mockAiExecute).not.toHaveBeenCalled();
    });
  });

  describe('verifyAll()', () => {
    it('forwards each step intent to run()', async () => {
      const runSpy = jest.spyOn(service, 'run').mockResolvedValue({ findings: [], claimCount: 1 });
      await service.verifyAll([{ index: 0, text: 'step-a', intent: 'goal' }], '/repo', { concurrency: 1 });
      expect(runSpy).toHaveBeenCalledTimes(1);
      expect(runSpy.mock.calls[0][0].intent).toBe('goal');
    });

    it('returns findingsPerStep with one entry per step and no failures on success', async () => {
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      const result = await service.verifyAll([{ index: 2, text: 'step-a' }, { index: 7, text: 'step-b' }], '/repo', { concurrency: 1 });
      expect([...result.findingsPerStep.keys()]).toEqual([2, 7]);
      expect(result.failures).toEqual([]);
    });

    it('calls getDiffFromRef exactly once regardless of step count', async () => {
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      await service.verifyAll([{ index: 0, text: 'a' }, { index: 1, text: 'b' }, { index: 2, text: 'c' }], '/repo', { concurrency: 1 });
      expect(mockGitService.getDiffFromRef).toHaveBeenCalledTimes(1);
    });

    it('collects a provider failure with stepIndex when one step rejects', async () => {
      mockAiExecute
        .mockResolvedValueOnce({ content: '{"findings":[]}' })
        .mockRejectedValueOnce(new Error('provider-error'));
      const result = await service.verifyAll([{ index: 2, text: 'step-a' }, { index: 7, text: 'step-b' }], '/repo', { concurrency: 1 });
      expect(result.findingsPerStep.size).toBe(2);
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0].category).toBe('provider');
      expect(result.failures[0].stepIndex).toBe(7);
    });

    it('returns a diff failure and makes no AI calls when getDiffFromRef throws', async () => {
      mockGitService.getDiffFromRef.mockRejectedValue(new Error('git-error'));
      const result = await service.verifyAll([{ index: 2, text: 'step-a' }], '/repo', { concurrency: 1 });
      expect(mockAiExecute).not.toHaveBeenCalled();
      expect(result.failures).toHaveLength(1);
      expect(result.failures[0].category).toBe('diff');
      expect(result.findingsPerStep.size).toBe(1);
      expect(result.findingsPerStep.get(2)).toEqual([]);
    });

    it('returns empty findingsPerStep and no failures for zero input steps', async () => {
      const result = await service.verifyAll([], '/repo', { concurrency: 1 });
      expect(result.findingsPerStep).toEqual(new Map());
      expect(result.failures).toEqual([]);
      expect(mockAiExecute).not.toHaveBeenCalled();
    });

    describe('concurrent execution', () => {
      const makeSteps = (count: number) => Array.from({ length: count }, (_, i) => ({ index: i, text: `step-${i}` }));
      const createDeferred = () => {
        let resolve!: (value: unknown) => void;
        let reject!: (error: unknown) => void;
        const promise = new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { promise, resolve, reject };
      };
      const flush = async () => {
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      };
      const respond = (findingText: string) => ({
        content: JSON.stringify({ findings: findingText ? [{ severity: 'error', claim: findingText, deviation: 'd' }] : [] }),
      });
      const promptStepIndex = (call: unknown[]): number => {
        const match = /step-(\d)/.exec((call[0] as { prompt: string }).prompt);
        return Number(match?.[1]);
      };

      const driveDeferreds = (count: number) => {
        const deferreds = Array.from({ length: count }, () => createDeferred());
        let active = 0;
        let peak = 0;
        mockAiExecute.mockImplementation((req: { prompt: string }) => {
          const index = Number(/step-(\d)/.exec(req.prompt)?.[1]);
          active += 1;
          peak = Math.max(peak, active);
          return deferreds[index].promise.finally(() => {
            active -= 1;
          });
        });
        return { deferreds, getPeak: () => peak };
      };

      it('runs at most `concurrency` AI calls at once', async () => {
        const { deferreds, getPeak } = driveDeferreds(5);
        const pending = service.verifyAll(makeSteps(5), '/repo', { concurrency: 2 });
        for (const d of deferreds) {
          await flush();
          d.resolve(respond(''));
        }
        await pending;

        expect(mockAiExecute).toHaveBeenCalledTimes(5);
        expect(mockAiExecute.mock.calls.map(promptStepIndex).sort()).toEqual([0, 1, 2, 3, 4]);
        expect(getPeak()).toBe(2);
        const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
        expect(mockAppendToLogFile).toHaveBeenCalledWith(
          'INFO', 'step-fidelity.batch steps=5 concurrency=2', 'step-verification',
        );
      });

      it('runs one AI call at a time when concurrency is 1', async () => {
        const { deferreds, getPeak } = driveDeferreds(3);
        const pending = service.verifyAll(makeSteps(3), '/repo', { concurrency: 1 });
        for (const d of deferreds) {
          await flush();
          d.resolve(respond(''));
        }
        await pending;

        expect(mockAiExecute).toHaveBeenCalledTimes(3);
        expect([...mockAiExecute.mock.calls].map(promptStepIndex).sort()).toEqual([0, 1, 2]);
        expect(getPeak()).toBe(1);
      });

      it('keeps findingsPerStep in step order when a later step resolves first', async () => {
        const { deferreds } = driveDeferreds(5);
        const pending = service.verifyAll(makeSteps(5), '/repo', { concurrency: 5 });
        await flush();
        deferreds[3].resolve(respond('finding-3'));
        for (const i of [0, 1, 2, 4]) deferreds[i].resolve(respond(`finding-${i}`));
        const result = await pending;

        expect(mockAiExecute).toHaveBeenCalledTimes(5);
        expect([...mockAiExecute.mock.calls].map(promptStepIndex).sort()).toEqual([0, 1, 2, 3, 4]);
        expect([...result.findingsPerStep.keys()]).toEqual([0, 1, 2, 3, 4]);
        for (let i = 0; i < 5; i += 1) {
          expect(result.findingsPerStep.get(i)?.[0]).toMatchObject({ claim: `finding-${i}` });
        }
      });

      it('orders failures by step index when steps fail out of order', async () => {
        const { deferreds } = driveDeferreds(5);
        const pending = service.verifyAll(makeSteps(5), '/repo', { concurrency: 5 });
        await flush();
        deferreds[4].reject(new Error('provider-4'));
        deferreds[1].reject(new Error('provider-1'));
        for (const i of [0, 2, 3]) deferreds[i].resolve(respond(''));
        const result = await pending;

        expect(mockAiExecute).toHaveBeenCalledTimes(5);
        expect([...mockAiExecute.mock.calls].map(promptStepIndex).sort()).toEqual([0, 1, 2, 3, 4]);
        expect(result.failures.map(f => f.stepIndex)).toEqual([1, 4]);
        expect(result.failures.every(f => f.category === 'provider')).toBe(true);
      });

      it('still yields findings for the other steps when one call is rejected', async () => {
        mockAiExecute.mockImplementation((req: { prompt: string }) =>
          /step-2/.test(req.prompt) ? Promise.reject(new Error('boom')) : Promise.resolve(respond('ok')),
        );
        const result = await service.verifyAll(makeSteps(5), '/repo', { concurrency: 2 });

        expect(mockAiExecute).toHaveBeenCalledTimes(5);
        expect([...mockAiExecute.mock.calls].map(promptStepIndex).sort()).toEqual([0, 1, 2, 3, 4]);
        expect([0, 1, 3, 4].every(i => result.findingsPerStep.get(i)?.length === 1)).toBe(true);
        expect(result.findingsPerStep.get(2)).toEqual([]);
      });
    });

    it('forwards assessorTarget provider and model to aiService.execute for each step', async () => {
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      await service.verifyAll(
        [{ index: 0, text: 'step-a' }, { index: 1, text: 'step-b' }],
        '/repo',
        { assessorTarget: { assessorProvider: 'openai', assessorModel: 'gpt-5.6-terra' }, concurrency: 1 },
      );
      expect(mockAiExecute).toHaveBeenCalledTimes(2);
      for (const call of mockAiExecute.mock.calls) {
        expect(call[0]).toMatchObject({ provider: 'openai', model: 'gpt-5.6-terra' });
      }
    });

    it('forwards assessorBackend to aiService.execute for each step when set', async () => {
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      await service.verifyAll(
        [{ index: 0, text: 'step-a' }, { index: 1, text: 'step-b' }],
        '/repo',
        {
          assessorTarget: { assessorProvider: 'anthropic', assessorModel: 'claude-haiku-4-5-20251001', assessorBackend: 'cli' },
          concurrency: 1,
        },
      );
      expect(mockAiExecute).toHaveBeenCalledTimes(2);
      for (const call of mockAiExecute.mock.calls) {
        expect(call[0]).toMatchObject({ backend: 'cli' });
      }
    });

    it('omits backend from aiService.execute when assessorBackend is not set', async () => {
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      await service.verifyAll(
        [{ index: 0, text: 'step-a' }],
        '/repo',
        { assessorTarget: { assessorProvider: 'openai', assessorModel: 'gpt-5.6-terra' }, concurrency: 1 },
      );
      const call = mockAiExecute.mock.calls[0][0];
      expect(call).not.toHaveProperty('backend');
    });
  });

  describe('verifyAll() untracked evidence', () => {
    const untrackedScript = {
      path: 'scripts/sea/release-local.sh',
      content: '#!/bin/sh\nset -eu\nyarn build:sea\n',
    };

    it('includes untracked file content in the fidelity prompt under a new-files heading', async () => {
      mockCollectUntrackedFiles.mockResolvedValue([untrackedScript]);
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });

      await service.verifyAll([{ index: 1, text: 'Create scripts/sea/release-local.sh with set -eu' }], '/repo', { concurrency: 1 });

      const prompt = mockAiExecute.mock.calls[0][0].prompt as string;
      expect(prompt).toContain('scripts/sea/release-local.sh');
      expect(prompt).toContain('set -eu');
      expect(prompt).toContain('New untracked files');
    });

    it('runs the fidelity check when the diff is empty but untracked files exist', async () => {
      mockGitService.getDiffFromRef.mockResolvedValue('');
      mockCollectUntrackedFiles.mockResolvedValue([untrackedScript]);
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });

      const result = await service.verifyAll([{ index: 1, text: 'Create the release script' }], '/repo', { concurrency: 1 });

      expect(mockAiExecute).toHaveBeenCalledTimes(1);
      expect(result.failures).toEqual([]);
    });

    it('keeps the tracked diff alongside the untracked content', async () => {
      mockCollectUntrackedFiles.mockResolvedValue([untrackedScript]);
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });

      await service.verifyAll([{ index: 1, text: 'Create the release script' }], '/repo', { concurrency: 1 });

      const prompt = mockAiExecute.mock.calls[0][0].prompt as string;
      expect(prompt).toContain('diff --git a/src/foo.ts b/src/foo.ts');
      expect(prompt).toContain('yarn build:sea');
    });
  });

  describe('diff budget', () => {
    const buildFileDiff = (filePath: string, body: string): string =>
      `diff --git a/${filePath} b/${filePath}\n--- a/${filePath}\n+++ b/${filePath}\n${body}`;

    it('passes a diff under the floor through untouched', async () => {
      const diff = [buildFileDiff('src/a.ts', '+a'), buildFileDiff('src/b.ts', '+b')].join('\n');
      mockGitService.getDiffFromRef.mockResolvedValue(diff);
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      await service.verifyAll([{ index: 0, text: 'edit src/a.ts' }], '/repo', { concurrency: 1 });
      expect(mockAiExecute.mock.calls[0][0].prompt).toContain(diff);
    });

    it('adds gap markers and logs the truncated path when the diff exceeds the ceiling', async () => {
      const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
      const diff = [
        buildFileDiff('src/a.ts', 'a'.repeat(100_000)),
        buildFileDiff('src/b.ts', 'b'.repeat(100_000)),
      ].join('\n');
      mockGitService.getDiffFromRef.mockResolvedValue(diff);
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      await service.verifyAll([{ index: 0, text: 'edit something' }], '/repo', { concurrency: 1 });
      const prompt: string = mockAiExecute.mock.calls[0][0].prompt;
      expect(prompt).toContain('evidence gap');
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'WARN', expect.stringContaining('step-fidelity.diff.truncated paths='), 'step-verification',
      );
    });

    it('keeps a step-mentioned file whole while truncating an unmentioned file', async () => {
      const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
      mockAppendToLogFile.mockClear();
      const mentioned = buildFileDiff('src/keep.ts', 'k'.repeat(50_000));
      const diff = [buildFileDiff('src/other.ts', 'o'.repeat(200_000)), mentioned].join('\n');
      mockGitService.getDiffFromRef.mockResolvedValue(diff);
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      await service.verifyAll([{ index: 0, text: 'edit src/keep.ts' }], '/repo', { concurrency: 1 });
      const prompt: string = mockAiExecute.mock.calls[0][0].prompt;
      expect(prompt).toContain(mentioned);
      expect(prompt).not.toContain('o'.repeat(200_000));
      expect(prompt).toContain('evidence gap');
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'WARN', 'step-fidelity.diff.truncated paths=src/other.ts', 'step-verification',
      );
    });
  });

  describe('path mention boundaries in the diff budget', () => {
    const buildFileDiff = (filePath: string, body: string): string =>
      `diff --git a/${filePath} b/${filePath}\n--- a/${filePath}\n+++ b/${filePath}\n${body}`;
    let mockAllocateEvidence: jest.SpyInstance;

    beforeEach(() => {
      mockAllocateEvidence = jest.spyOn(evidenceBudget, 'allocateEvidence');
    });

    afterEach(() => jest.restoreAllMocks());

    it('keeps src/a.tsx whole and truncates src/a.ts when the step names only src/a.tsx', async () => {
      const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
      mockAppendToLogFile.mockClear();
      const tsx = buildFileDiff('src/a.tsx', 'x'.repeat(50_000));
      const diff = [buildFileDiff('src/a.ts', 't'.repeat(100_000)), tsx].join('\n');
      mockGitService.getDiffFromRef.mockResolvedValue(diff);
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      await service.verifyAll([{ index: 0, text: 'edit src/a.tsx' }], '/repo', { concurrency: 1 });
      expect(mockAiExecute).toHaveBeenCalledTimes(1);
      const prompt: string = mockAiExecute.mock.calls[0][0].prompt;
      expect(prompt).toContain(tsx);
      expect(prompt).not.toContain('t'.repeat(100_000));
      expect(mockAppendToLogFile).toHaveBeenCalledWith(
        'WARN', 'step-fidelity.diff.truncated paths=src/a.ts', 'step-verification',
      );
      expect(mockAllocateEvidence).toHaveBeenCalledTimes(1);
      const sections: EvidenceSection[] = mockAllocateEvidence.mock.calls[0][0];
      expect(sections.map(section => [section.path, section.mentioned])).toEqual([
        ['src/a.ts', false],
        ['src/a.tsx', true],
      ]);
    });

    it('marks src/a.ts as mentioned when the step text carries a repo prefix that is stripped', async () => {
      const ts = buildFileDiff('src/a.ts', 't'.repeat(50_000));
      const diff = [ts, buildFileDiff('src/a.tsx', 'x'.repeat(100_000))].join('\n');
      mockGitService.getDiffFromRef.mockResolvedValue(diff);
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      const [strippedStep] = stripRepoNamePrefix([{ index: 0, text: 'edit shop/src/a.ts' }], '/repos/shop');
      expect(strippedStep.text).toBe('edit src/a.ts');
      await service.verifyAll([strippedStep], '/repos/shop', { concurrency: 1 });
      expect(mockAllocateEvidence).toHaveBeenCalledTimes(1);
      const sections: EvidenceSection[] = mockAllocateEvidence.mock.calls[0][0];
      expect(sections.map(section => [section.path, section.mentioned])).toEqual([
        ['src/a.ts', true],
        ['src/a.tsx', false],
      ]);
      expect(mockAiExecute.mock.calls[0][0].prompt).toContain(ts);
    });
  });

  describe('diff budget gaps', () => {
    it('falls back to a head and tail slice with a gap marker and one log line for an unsectioned diff', async () => {
      const { appendToLogFile: mockAppendToLogFile } = jest.requireMock('../common/logger/log-file-writer');
      mockAppendToLogFile.mockClear();
      mockGitService.getDiffFromRef.mockResolvedValue(`HEAD${'m'.repeat(200_000)}TAIL`);
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });

      await service.verifyAll([{ index: 0, text: 'a' }, { index: 1, text: 'b' }], '/repo', { concurrency: 1 });

      const prompt: string = mockAiExecute.mock.calls[0][0].prompt;
      expect(prompt).toContain('[... evidence gap:');
      expect(prompt).toContain('unknown, not absent');
      expect(prompt).toContain('TAIL');
      expect(mockAppendToLogFile.mock.calls.filter(call => String(call[1]).includes('step-fidelity.diff.truncated')))
        .toHaveLength(1);
    });
  });

  describe('buildSpecFidelityPrompt', () => {
    afterEach(() => jest.restoreAllMocks());

    it('includes the stepText verbatim', () => {
      const prompt = buildSpecFidelityPrompt({ stepText: 'must use /\\.ts$/ regex', diff: 'diff' });
      expect(prompt).toContain('must use /\\.ts$/ regex');
    });

    it('includes the diff verbatim', () => {
      const prompt = buildSpecFidelityPrompt({ stepText: 'step', diff: '+const x = 1;' });
      expect(prompt).toContain('+const x = 1;');
    });

    it('includes the JSON output shape instruction', () => {
      const prompt = buildSpecFidelityPrompt({ stepText: 'step', diff: 'diff' });
      expect(prompt).toContain('{"claimCount":');
    });

    it('adds an Intent section with the downgrade rule when an intent is given', () => {
      const prompt = buildSpecFidelityPrompt({ stepText: 'step', diff: 'diff', intent: 'route all lookups through the resolver' });
      expect(prompt).toContain('## Intent\n\nroute all lookups through the resolver');
      expect(prompt).toContain('a literal that differs from the diff is a "warning", not an "error"');
      expect(prompt).toContain('Only intents checkable from the diff count');
    });

    it.each([undefined, null, ''])('renders exactly the intent-free prompt when intent is %p', intent => {
      const prompt = buildSpecFidelityPrompt({ stepText: 'step', diff: 'diff', intent });
      expect(prompt).toBe(buildSpecFidelityPrompt({ stepText: 'step', diff: 'diff' }));
      expect(prompt).not.toContain('## Intent');
      expect(prompt).not.toContain('checkable from the diff');
    });
  });

  describe('buildSpecFidelityPrompt with a plan problem', () => {
    const planProblem = { reason: 'resolver differs from plan text', instead: 'matched the runtime resolver' };

    it('adds an Implementer reported section with the reason and alternative', () => {
      const prompt = buildSpecFidelityPrompt({ stepText: 'step', diff: 'diff', planProblem });
      expect(prompt).toContain(
        '## Implementer reported\n\nReason: resolver differs from plan text\nDone instead: matched the runtime resolver',
      );
    });

    it('tells the auditor to judge the alternative and keeps unsound alternatives as errors', () => {
      const prompt = buildSpecFidelityPrompt({ stepText: 'step', diff: 'diff', planProblem });
      expect(prompt).toContain('The implementer reported this step as wrong');
      expect(prompt).toContain('Judge whether the alternative is sound');
      expect(prompt).toContain('If the alternative is sound, a literal that differs from the diff is a "warning"');
      expect(prompt).toContain('If the alternative is unsound or unrelated to the step purpose, literal mismatches stay "error"');
    });

    it('renders the prior prompt byte-for-byte without a plan problem', () => {
      const prompt = buildSpecFidelityPrompt({ stepText: 'step', diff: 'diff' });
      const withReport = buildSpecFidelityPrompt({ stepText: 'step', diff: 'diff', planProblem });
      const stripped = withReport
        .replace('## Implementer reported\n\nReason: resolver differs from plan text\nDone instead: matched the runtime resolver\n\n', '')
        .replace(/\n\nThe implementer reported this step as wrong[\s\S]*$/, '');
      expect(stripped).toBe(prompt);
      expect(prompt.startsWith('## Plan step\n\nstep\n\n## Changed files diff\n\ndiff\n\n## Your task\n\n')).toBe(true);
      expect(prompt.endsWith(
        'Return {"claimCount":<n>,"findings":[]} when there are no deviations; claimCount is 0 when the step makes no literal claim.',
      )).toBe(true);
      expect(prompt).not.toContain('Implementer reported');
    });

    it('passes step.planProblem into the AI prompt from verifyAll', async () => {
      mockAiExecute.mockResolvedValue({ content: '{"findings":[]}' });
      await service.verifyAll([{ index: 0, text: 'step-a', planProblem }], '/repo', { concurrency: 1 });
      expect(mockAiExecute).toHaveBeenCalledTimes(1);
      expect(mockAiExecute.mock.calls[0][0].prompt).toContain('Reason: resolver differs from plan text');
    });
  });

  describe('stepFidelityResponseJsonSchema', () => {
    it('has an object root with additionalProperties false and required findings', () => {
      expect((stepFidelityResponseJsonSchema as Record<string, unknown>).type).toBe('object');
      expect((stepFidelityResponseJsonSchema as Record<string, unknown>).additionalProperties).toBe(false);
      expect((stepFidelityResponseJsonSchema as Record<string, unknown>).required).toContain('findings');
      expect((stepFidelityResponseJsonSchema as Record<string, unknown>).required).toContain('claimCount');
    });

    it('has finding items with all three properties required and no propertyNames keyword', () => {
      const props = (stepFidelityResponseJsonSchema as Record<string, unknown>)
        .properties as Record<string, unknown>;
      const items = (props.findings as Record<string, unknown>).items as Record<string, unknown>;
      expect(items.type).toBe('object');
      expect(items.additionalProperties).toBe(false);
      expect(items.required as string[]).toEqual(expect.arrayContaining(['severity', 'claim', 'deviation']));
      expect(items).not.toHaveProperty('propertyNames');
    });
  });
});
