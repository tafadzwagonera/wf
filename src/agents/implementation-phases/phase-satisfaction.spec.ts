import { appendToLogFile } from '../../common/logger/log-file-writer';
import type { StepFidelityVerificationResult } from '../../common/types/step-spec-fidelity.schema';
import type { PhaseScope } from './phase-plan';
import { isPhaseSatisfied } from './phase-satisfaction';

jest.mock('../../common/logger/log-file-writer');

const repoDir = '/repos/wf';

const createScope = (overrides: { filePaths?: string[]; isFinal?: boolean } = {}): PhaseScope => ({
  phase: {
    label: 'One', stepIndices: [0, 1],
    ...('filePaths' in overrides ? { filePaths: overrides.filePaths } : { filePaths: ['wf/src/a.ts', 'wf/src/untracked.ts'] }),
  } as PhaseScope['phase'],
  steps: [{ text: 'Update src/a.ts', intent: 'add a' }, { text: 'Update src/b.ts' }],
  isFinal: overrides.isFinal ?? false,
});

const emptyResult = (): StepFidelityVerificationResult => ({
  findingsPerStep: new Map([[0, []]]), failures: [], uncheckedStepIndices: [],
});

const createDeps = (overrides: { changed?: Set<string> | undefined; verify?: jest.Mock } = {}) => ({
  listChangedFiles: jest.fn().mockResolvedValue('changed' in overrides ? overrides.changed : new Set(['src/a.ts', 'src/untracked.ts'])),
  verifyAll: overrides.verify ?? jest.fn().mockResolvedValue(emptyResult()),
});

const run = (scope: PhaseScope, deps: ReturnType<typeof createDeps>, affectedRepositories: string[] = ['wf']) =>
  isPhaseSatisfied({
    scope, repoDir, repoName: 'wf', affectedRepositories,
    listChangedFiles: deps.listChangedFiles, verifyAll: deps.verifyAll,
  });

const expectedSteps = [{ index: 0, text: 'Update src/a.ts', intent: 'add a' }, { index: 1, text: 'Update src/b.ts' }];

type ExpectedCalls = { listChangedFiles: boolean; verifyAll: boolean };

const expectCalls = (deps: ReturnType<typeof createDeps>, expected: ExpectedCalls) => {
  const calls = { listChangedFiles: deps.listChangedFiles, verifyAll: deps.verifyAll };
  for (const [name, mock] of Object.entries(calls)) {
    expect(mock).toHaveBeenCalledTimes(expected[name as keyof ExpectedCalls] ? 1 : 0);
  }
  if (expected.listChangedFiles) expect(deps.listChangedFiles.mock.calls[0]).toEqual([repoDir]);
  if (expected.verifyAll) expect(deps.verifyAll.mock.calls[0]).toEqual([expectedSteps, repoDir]);
};

const none: ExpectedCalls = { listChangedFiles: false, verifyAll: false };
const listed: ExpectedCalls = { ...none, listChangedFiles: true };
const verified: ExpectedCalls = { ...listed, verifyAll: true };

const loggedMessages = (): string[] => (appendToLogFile as jest.Mock).mock.calls.map(call => call[1]);

const expectNotSatisfiedLog = (reason: string) => {
  const logCalls = (appendToLogFile as jest.Mock).mock.calls;
  expect(logCalls).toContainEqual([
    'INFO', `implement.phase.not-satisfied label=One reason=${reason} checkedSteps=${expectedSteps.length}`, 'implement-phase',
  ]);
};

describe('isPhaseSatisfied', () => {
  beforeEach(() => (appendToLogFile as jest.Mock).mockClear());
  afterEach(() => jest.restoreAllMocks());

  it('is satisfied when every repo-prefixed phase file is in the changed set and fidelity is clean', async () => {
    const deps = createDeps({ changed: new Set(['src/a.ts', 'src/untracked.ts', 'src/other.ts']) });

    const satisfied = await run(createScope(), deps);

    expect(satisfied).toBe(true);
    expectCalls(deps, verified);
    expect(loggedMessages().filter(message => message.startsWith('implement.phase.not-satisfied'))).toHaveLength(0);
  });

  it('is not satisfied when a step had no checked claim', async () => {
    const verify = jest.fn().mockResolvedValue({
      findingsPerStep: new Map([[0, []], [1, []]]), failures: [], uncheckedStepIndices: [1],
    });
    const deps = createDeps({ verify });

    const satisfied = await run(createScope(), deps);

    expect(satisfied).toBe(false);
    expectCalls(deps, verified);
    expectNotSatisfiedLog('unchecked-steps');
  });

  it('ignores phase files prefixed with another plan repo', async () => {
    const deps = createDeps({ changed: new Set(['src/a.ts']) });
    const scope = createScope({ filePaths: ['src/a.ts', 'other/src/z.ts'] });

    const satisfied = await run(scope, deps, ['wf', 'other']);

    expect(satisfied).toBe(true);
    expectCalls(deps, verified);
  });

  it('still requires unprefixed phase files in a mixed list', async () => {
    const deps = createDeps({ changed: new Set(['src/a.ts']) });
    const scope = createScope({ filePaths: ['src/a.ts', 'src/b.ts'] });

    const satisfied = await run(scope, deps, ['wf', 'other']);

    expect(satisfied).toBe(false);
    expectCalls(deps, listed);
  });

  it('is not satisfied when every phase file belongs to another plan repo', async () => {
    const deps = createDeps();
    const scope = createScope({ filePaths: ['other/src/z.ts'] });

    const satisfied = await run(scope, deps, ['wf', 'other']);

    expect(satisfied).toBe(false);
    expectCalls(deps, none);
  });

  it('is not satisfied when the phase lists an empty file list', async () => {
    const deps = createDeps();

    const satisfied = await run(createScope({ filePaths: [] }), deps);

    expect(satisfied).toBe(false);
    expectCalls(deps, none);
  });

  it('is not satisfied when a phase file is unchanged, without running fidelity', async () => {
    const deps = createDeps({ changed: new Set(['src/a.ts']) });

    const satisfied = await run(createScope(), deps);

    expect(satisfied).toBe(false);
    expectCalls(deps, listed);
    expect((appendToLogFile as jest.Mock).mock.calls).toContainEqual([
      'INFO', `implement.phase.not-satisfied label=One reason=unchanged-files checkedSteps=0`, 'implement-phase',
    ]);
  });

  it('is not satisfied when the phase lists no files', async () => {
    const deps = createDeps();

    const satisfied = await run(createScope({ filePaths: undefined }), deps);

    expect(satisfied).toBe(false);
    expectCalls(deps, none);
  });

  it('is not satisfied when changed files cannot be listed', async () => {
    const deps = createDeps({ changed: undefined });

    const satisfied = await run(createScope(), deps);

    expect(satisfied).toBe(false);
    expectCalls(deps, listed);
  });

  it('is not satisfied when fidelity reports a finding', async () => {
    const finding = { severity: 'warning', claim: 'c', deviation: 'd' };
    const verify = jest.fn().mockResolvedValue({
      findingsPerStep: new Map([[0, [finding]]]), failures: [], uncheckedStepIndices: [],
    });
    const deps = createDeps({ verify });

    const satisfied = await run(createScope(), deps);

    expect(satisfied).toBe(false);
    expectCalls(deps, verified);
    expectNotSatisfiedLog('step-findings');
  });

  it('is not satisfied when fidelity assessment failed', async () => {
    const verify = jest.fn().mockResolvedValue({
      findingsPerStep: new Map([[0, []]]), failures: [{ category: 'provider', cause: 'x' }], uncheckedStepIndices: [],
    });
    const deps = createDeps({ verify });

    const satisfied = await run(createScope(), deps);

    expect(satisfied).toBe(false);
    expectCalls(deps, verified);
    expectNotSatisfiedLog('fidelity-failures');
  });

  it('logs and is not satisfied when the check throws', async () => {
    const verify = jest.fn().mockRejectedValue(new Error('boom'));
    const deps = createDeps({ verify });

    const satisfied = await run(createScope(), deps);

    expect(satisfied).toBe(false);
    expectCalls(deps, verified);
    const [level, message, context] = (appendToLogFile as jest.Mock).mock.calls[0];
    expect(level).toBe('WARN');
    expect(message).toContain('implement.phase.satisfaction-check-failed');
    expect(context).toBe('implement-phase');
  });

  it('final phase is never satisfied, without listing files or running fidelity', async () => {
    const deps = createDeps();

    const satisfied = await run(createScope({ isFinal: true }), deps);

    expect(satisfied).toBe(false);
    expectCalls(deps, none);
  });
});
