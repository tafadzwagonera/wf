import { appendToLogFile } from '../../common/logger/log-file-writer';
import type { ImplementerResult, PlanArtifact } from '../interfaces';
import {
  buildSkippedPhaseResult, formatPhaseFailure, mergePhaseResults, narrowPlanToPhase, resolvePhaseScopes,
} from './phase-plan';

jest.mock('../../common/logger/log-file-writer');

type ImplementationResult = Extract<ImplementerResult, { type: 'implementation' }>;

const createResult = (overrides: Partial<ImplementationResult>): ImplementationResult => ({
  type: 'implementation', hasChanges: false, branchName: null, verificationOutcomes: [], ...overrides,
});

const summary = (index: number) => ({
  assessments: [{ index, status: 'done' as const }], rounds: index + 1, done: 1, pending: 0, unverifiable: 0, suppressed: 0,
});

describe('mergePhaseResults', () => {
  afterEach(() => jest.restoreAllMocks());

  it('merges step verification summaries across phases', () => {
    const merged = mergePhaseResults(
      [createResult({ stepVerification: summary(0) })], createResult({ stepVerification: summary(1) }),
    );

    expect(merged.stepVerification).toEqual({
      assessments: [{ index: 0, status: 'done' }, { index: 1, status: 'done' }],
      rounds: 2, done: 2, pending: 0, unverifiable: 0, suppressed: 0,
    });
  });

  it('leaves step verification absent when no phase produced one', () => {
    expect(mergePhaseResults([createResult({})], createResult({})).stepVerification).toBeUndefined();
  });
});

describe('buildSkippedPhaseResult', () => {
  afterEach(() => jest.restoreAllMocks());

  const createPrevious = (): ImplementationResult => createResult({
    sessionId: 's1', branchName: 'b1', modelsUsed: ['m1'], resolvedSkills: ['k'], hasChanges: true,
    verificationOutcomes: [{ id: 'a', command: 'yarn test', policy: 'enforced', status: 'passed' }],
    planProblems: [{ step: 1, reason: 'p' } as unknown as NonNullable<ImplementationResult['planProblems']>[number]],
    passCount: 2, stepVerification: summary(0),
  });

  it('keeps session identity and zeroes per-phase work', () => {
    const skipped = buildSkippedPhaseResult(createPrevious());

    expect(skipped.sessionId).toBe('s1');
    expect(skipped.branchName).toBe('b1');
    expect(skipped.modelsUsed).toEqual(['m1']);
    expect(skipped.resolvedSkills).toEqual(['k']);
    expect(skipped.hasChanges).toBe(false);
    expect(skipped.verificationOutcomes).toEqual([]);
    expect(skipped.planProblems).toEqual([]);
    expect(skipped.passCount).toBe(0);
    expect(skipped.stepVerification).toBeUndefined();
  });

  it('merges as a no-op after the previous result', () => {
    const previous = createPrevious();

    const merged = mergePhaseResults([previous], buildSkippedPhaseResult(previous));

    expect(merged.sessionId).toBe('s1');
    expect(merged.modelsUsed).toEqual(['m1']);
    expect(merged.hasChanges).toBe(true);
    expect(merged.passCount).toBe(2);
    expect(merged.verificationOutcomes).toEqual(previous.verificationOutcomes);
  });
});

describe('resolvePhaseScopes', () => {
  afterEach(() => jest.restoreAllMocks());

  it('logs a dropped out-of-range phase index', () => {
    const steps = [{ text: 'Update src/a.ts' }, { text: 'Update src/b.ts' }];

    const scopes = resolvePhaseScopes(steps, steps, [{ label: 'One', stepIndices: [0, 7], filePaths: [] }]);

    expect(scopes[0].steps).toEqual([steps[0]]);
    expect(appendToLogFile).toHaveBeenCalledTimes(1);
    const [level, message] = jest.mocked(appendToLogFile).mock.calls[0];
    expect(level).toBe('WARN');
    expect(message).toContain('implement.phase.index-dropped');
  });
});

describe('narrowPlanToPhase', () => {
  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('keeps only the checks a non-final phase names', () => {
    const planArtifact: PlanArtifact = {
      plan: {
        steps: [{ description: 'Fix auth' }],
        verification: {
          targeted: [
            { id: 'a-test', run: 'yarn test a.spec.ts', policy: 'enforced' },
            { id: 'b-test', run: 'yarn test b.spec.ts', policy: 'enforced' },
          ],
        },
      },
      action: 'fix',
      path: '/tmp/plan.json',
    } as unknown as PlanArtifact;

    const scope = {
      phase: { label: 'One', stepIndices: [0], filePaths: [], verifyAfter: ['yarn test a.spec.ts', 'cd wf && yarn test b.spec.ts'] },
      steps: [{ text: 'Fix auth' }],
      isFinal: false,
    };

    const narrowed = narrowPlanToPhase(planArtifact, scope);

    expect(narrowed.plan.verification?.targeted).toEqual([
      { id: 'a-test', run: 'yarn test a.spec.ts', policy: 'enforced' },
    ]);
  });

  it('logs a checkpoint that matches no targeted check', () => {
    const planArtifact: PlanArtifact = {
      plan: {
        steps: [{ description: 'Fix auth' }],
        verification: {
          targeted: [
            { id: 'a-test', run: 'yarn test a.spec.ts', policy: 'enforced' },
            { id: 'b-test', run: 'yarn test b.spec.ts', policy: 'enforced' },
          ],
        },
      },
      action: 'fix',
      path: '/tmp/plan.json',
    } as unknown as PlanArtifact;

    const scope = {
      phase: { label: 'One', stepIndices: [0], filePaths: [], verifyAfter: ['yarn test a.spec.ts', 'cd wf && yarn test b.spec.ts'] },
      steps: [{ text: 'Fix auth' }],
      isFinal: false,
    };

    narrowPlanToPhase(planArtifact, scope);

    expect(appendToLogFile).toHaveBeenCalledTimes(1);
    const [level, message] = jest.mocked(appendToLogFile).mock.calls[0];
    expect(level).toBe('WARN');
    expect(message).toContain('implement.phase.checkpoint-unmatched');
    expect(message).toContain('label=One');
  });
});

describe('formatPhaseFailure', () => {
  it('says re-running repeats earlier phases unless they are already satisfied', () => {
    const message = formatPhaseFailure({
      phase: { label: 'Two', stepIndices: [1] }, cause: 'boom', finished: ['One'], planPath: 'plan.json', repoName: 'wf',
    });

    expect(message).toContain(
      'finished edits stay in the tree and re-running repeats earlier phases unless they are already satisfied.',
    );
    expect(message).toContain('-r wf');
  });
});
