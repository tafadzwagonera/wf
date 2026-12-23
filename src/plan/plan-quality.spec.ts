import {
  buildNeedleSearchCommand,
  createPlanQualityError,
  formatPlanQualityViolations,
  reportPlanQualityViolations,
  validatePlanQuality,
  validatePlanQualityWithLookups,
} from './plan-quality';
import * as logFileWriter from '../common/logger/log-file-writer';
import { findConfigReadClusters } from '../common/utils/find-existing-resolvers';
import type { NodeInfra, TestInfraContext } from '../common/types/detection.schema';
import { formatRunnerInvocation } from '../common/utils/verification-commands';
import { planStepPrinciples } from '../integrations/ai/prompt-fragments';
import { execFileSync } from 'node:child_process';

jest.mock('../common/utils/find-existing-resolvers');
jest.mock('node:child_process', () => ({ ...jest.requireActual('node:child_process'), execFileSync: jest.fn() }));

describe('validatePlanQuality', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    [[0], [0], 'duplicate'],
    [[0], [], 'missing'],
    [[0], [2], 'out of range'],
  ])('rejects %s and %s phase ownership with %s guidance', (first, second, message) => {
    const result = validatePlanQuality({ plan: {
      steps: [{ description: 'First' }, { description: 'Second' }],
      affectedFiles: ['src/a.ts'],
      phases: [
        { label: 'One', stepIndices: first, filePaths: ['src/a.ts'], verifyAfter: ['yarn test'] },
        { label: 'Two', stepIndices: second, filePaths: ['src/a.ts'], verifyAfter: ['yarn test'] },
      ],
      verification: { targeted: [{ id: 'test', run: 'yarn test', policy: 'enforced' }] },
    } });

    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'phase-ownership', message: expect.stringContaining(message) }),
      expect.objectContaining({ ruleId: 'phase-file-coverage', message: expect.stringContaining('src/a.ts') }),
    ]));
  });

  it('rejects unknown phase files and unregistered checkpoints', () => {
    const result = validatePlanQuality({ plan: {
      steps: [{ description: 'First' }],
      affectedFiles: ['src/a.ts'],
      phases: [{ label: 'One', stepIndices: [0], filePaths: ['src/unknown.ts'], verifyAfter: ['yarn lint'] }],
      verification: { targeted: [{ id: 'test', run: 'yarn test', policy: 'enforced' }] },
    } });

    const messages = result.filter(violation => violation.ruleId === 'phase-ownership').map(violation => violation.message);
    expect(messages.join('\n')).toContain('src/unknown.ts');
    expect(messages.join('\n')).toContain('yarn lint');
    expect(result.filter(violation => violation.ruleId === 'phase-file-coverage')).toEqual([]);
  });

  it('resolves phase-ownership repositories from params when the plan omits affectedRepositories', () => {
    const buildPlan = (planRepositories?: string[]) => ({
      steps: [{ description: 'First' }],
      affectedFiles: [{ filePath: 'repo-a/src/a.ts', status: 'to-create' as const }],
      phases: [{ label: 'One', stepIndices: [0], filePaths: ['src/a.ts'] }],
      ...(planRepositories ? { affectedRepositories: planRepositories } : {}),
    });

    for (const planRepositories of [undefined, []]) {
      const result = validatePlanQuality({ plan: buildPlan(planRepositories), affectedRepositories: ['repo-a'] });

      expect(result.filter(violation => violation.ruleId === 'phase-ownership'
        && violation.message.includes('unknown files'))).toEqual([]);
      expect(result.filter(violation => violation.ruleId === 'phase-file-coverage')).toEqual([]);
    }
  });

  describe('plan size rules', () => {
    const toCreateEntries = (count: number, prefix = 'src/w'): { filePath: string; status: 'to-create' }[] =>
      Array.from({ length: count }, (_, index) => ({ filePath: `${prefix}${index}.ts`, status: 'to-create' as const }));
    const pathsOf = (entries: { filePath: string }[]): string[] => entries.map(entry => entry.filePath);
    const sizeRuleIds = (plan: Parameters<typeof validatePlanQuality>[0]['plan'], source?: 'generated' | 'loaded'): string[] =>
      validatePlanQuality({ plan, source })
        .map(violation => violation.ruleId)
        .filter(ruleId => /size|coverage/.test(ruleId));
    const phaseOf = (label: string, filePaths: string[]) => ({ label, stepIndices: [], filePaths });

    it('accepts 15 written paths without phases', () => {
      expect(sizeRuleIds({ affectedFiles: toCreateEntries(15) })).toEqual([]);
    });

    it('rejects 16 written paths without phases with grouping guidance', () => {
      const result = validatePlanQuality({ plan: { affectedFiles: toCreateEntries(16) } })
        .filter(violation => violation.ruleId === 'plan-size-cap');

      expect(result).toHaveLength(1);
      expect(result[0].message).toContain('16');
      expect(result[0].message).toContain('group the writes into phases of 15 or fewer');
    });

    it('accepts two phases of 10 covering all 20 paths', () => {
      const entries = toCreateEntries(20);
      const paths = pathsOf(entries);

      expect(sizeRuleIds({
        affectedFiles: entries,
        phases: [phaseOf('One', paths.slice(0, 10)), phaseOf('Two', paths.slice(10))],
      })).toEqual([]);
    });

    it('rejects a phase with 16 filePaths', () => {
      const entries = toCreateEntries(16);

      expect(sizeRuleIds({ affectedFiles: entries, phases: [phaseOf('Big', pathsOf(entries))] }))
        .toEqual(['phase-size-cap']);
    });

    it('rejects a written path that sits in no phase', () => {
      const entries = toCreateEntries(3);
      const paths = pathsOf(entries);
      const result = validatePlanQuality({ plan: {
        affectedFiles: entries, phases: [phaseOf('One', paths.slice(0, 2))],
      } }).filter(violation => violation.ruleId === 'phase-file-coverage');

      expect(result).toHaveLength(1);
      expect(result[0].message).toContain(paths[2]);
    });

    it('rejects a written path that sits in two phases', () => {
      const entries = toCreateEntries(2);
      const paths = pathsOf(entries);
      const result = validatePlanQuality({ plan: {
        affectedFiles: entries, phases: [phaseOf('One', paths), phaseOf('Two', [paths[0]])],
      } }).filter(violation => violation.ruleId === 'phase-file-coverage');

      expect(result).toHaveLength(1);
      expect(result[0].message).toContain(paths[0]);
    });

    it('reports only phase-ownership when a phase has no filePaths', () => {
      const result = validatePlanQuality({ plan: {
        affectedFiles: toCreateEntries(20), phases: [{ label: 'one', stepIndices: [0] }],
      } });

      expect(result).toEqual(expect.arrayContaining([
        expect.objectContaining({ ruleId: 'phase-ownership', message: expect.stringContaining('missing files') }),
      ]));
      expect(result.filter(violation => violation.ruleId === 'phase-file-coverage')).toEqual([]);
    });

    it('ignores not-found paths in per-phase counts', () => {
      const entries = toCreateEntries(15);
      const missing = toCreateEntries(2, 'src/missing').map(entry => ({ ...entry, status: 'not-found' as const }));

      expect(sizeRuleIds({
        affectedFiles: [...entries, ...missing],
        phases: [phaseOf('One', [...pathsOf(entries), ...pathsOf(missing)])],
      })).toEqual([]);
    });

    it('makes a 46-path plan critical', () => {
      const result = validatePlanQuality({ plan: { affectedFiles: toCreateEntries(46) } })
        .filter(violation => violation.ruleId === 'plan-size-ceiling');

      expect(result).toHaveLength(1);
      expect(result[0].message).toContain('split the source');
    });

    it('does not count not-found entries or affectedFilesContext paths', () => {
      const plan = {
        affectedFiles: [
          ...toCreateEntries(15),
          ...toCreateEntries(5, 'src/missing').map(entry => ({ ...entry, status: 'not-found' as const })),
        ],
        affectedFilesContext: pathsOf(toCreateEntries(5, 'src/ctx')),
      } as unknown as Parameters<typeof validatePlanQuality>[0]['plan'];

      expect(sizeRuleIds(plan)).toEqual([]);
    });

    it('counts a repo-prefixed and a bare form of the same file once', () => {
      const entries = toCreateEntries(15);
      const plan = {
        affectedRepositories: ['repo-a'],
        affectedFiles: [...entries, { filePath: `repo-a/${entries[0].filePath}`, status: 'to-create' as const }],
      };

      expect(sizeRuleIds(plan)).toEqual([]);
    });

    it('only advises with legacy ids for a loaded 153-path plan without phases', () => {
      expect(sizeRuleIds({ affectedFiles: toCreateEntries(153) }, 'loaded'))
        .toEqual(['legacy-plan-size-cap', 'legacy-plan-size-ceiling']);
    });

    it('counts a repo-prefixed duplicate inside a phase once', () => {
      const entries = toCreateEntries(15);
      const paths = pathsOf(entries);

      expect(sizeRuleIds({
        affectedRepositories: ['repo-a'],
        affectedFiles: entries,
        phases: [phaseOf('One', [...paths, `repo-a/${paths[0]}`])],
      })).toEqual([]);
    });

    it('strips repo prefixes using params.affectedRepositories when the plan omits them', () => {
      const entries = toCreateEntries(15);
      const paths = pathsOf(entries);

      const ruleIdsWithRepos = validatePlanQuality({
        plan: {
          affectedFiles: [...entries, { filePath: `repo-a/${entries[0].filePath}`, status: 'to-create' as const }],
        },
        affectedRepositories: ['repo-a'],
      })
        .map(violation => violation.ruleId)
        .filter(ruleId => /size|coverage/.test(ruleId));

      expect(ruleIdsWithRepos).not.toContain('plan-size-cap');
      expect(ruleIdsWithRepos).not.toContain('plan-size-ceiling');

      const ruleIdsWithEmptyRepos = validatePlanQuality({
        plan: {
          affectedFiles: [...entries, { filePath: `repo-a/${entries[0].filePath}`, status: 'to-create' as const }],
          affectedRepositories: [],
        },
        affectedRepositories: ['repo-a'],
      })
        .map(violation => violation.ruleId)
        .filter(ruleId => /size|coverage/.test(ruleId));

      expect(ruleIdsWithEmptyRepos).not.toContain('plan-size-cap');
      expect(ruleIdsWithEmptyRepos).not.toContain('plan-size-ceiling');

      const ruleIdsNoRepoList = validatePlanQuality({
        plan: {
          affectedFiles: [...entries, { filePath: `repo-a/${entries[0].filePath}`, status: 'to-create' as const }],
        },
      })
        .map(violation => violation.ruleId)
        .filter(ruleId => /size|coverage/.test(ruleId));

      expect(ruleIdsNoRepoList).toContain('plan-size-cap');
    });
  });

  it.each([undefined, []])('accepts optional phase checkpoints: %s', verifyAfter => {
    const result = validatePlanQuality({ plan: {
      steps: [{ description: 'First' }], affectedFiles: ['src/a.ts'],
      phases: [{ label: 'One', stepIndices: [0], filePaths: ['src/a.ts'], verifyAfter }],
    } });

    expect(result.filter(violation => violation.ruleId === 'phase-ownership')).toEqual([]);
  });

  it('accepts a registered enforced checkpoint', () => {
    const result = validatePlanQuality({ plan: {
      steps: [{ description: 'First' }], affectedFiles: ['src/a.ts'],
      phases: [{ label: 'One', stepIndices: [0], filePaths: ['src/a.ts'], verifyAfter: ['yarn test'] }],
      verification: { targeted: [{ id: 'test', run: 'yarn test', policy: 'enforced' }] },
    } });

    expect(result.filter(item => item.ruleId === 'phase-ownership')).toEqual([]);
  });

  it.each(['Ensure the snapshot tests pass before merge', 'Verify captured output matches the expected result'])(
    'accepts prerequisite wording: %s', reason => {
      const result = validatePlanQuality({ plan: { verification: { targeted: [{
        id: 'prerequisite', run: 'yarn test', policy: 'enforced', reason,
      }] } } });

      expect(result.filter(item => item.ruleId === 'pre-implementation-observation')).toEqual([]);
    });

  describe('existence checks for created and relocated paths', () => {
    const createPlan = (run?: string, waivers: { id: string; reason: string }[] = []) => ({
      steps: [{ description: 'Create `src/x/index.ts` exporting the domain' }],
      verification: {
        targeted: run ? [{ id: 'exists', run, policy: 'enforced' as const }] : [],
        waivers,
      },
    });
    const relocatePlan = (run: string) => ({
      steps: [{ description: 'Relocate `src/old/a.ts` to `src/new/a.ts` with mv' }],
      verification: { targeted: [{ id: 'moved', run, policy: 'enforced' as const }] },
    });
    const ruleIds = (violations: { ruleId: string }[]) => violations.map(violation => violation.ruleId);

    it('requires an existence check for a created path', () => {
      const result = validatePlanQuality({ plan: createPlan() });

      expect(result).toEqual(expect.arrayContaining([
        expect.objectContaining({ ruleId: 'existence-check-required', message: expect.stringContaining('src/x/index.ts') }),
      ]));
    });

    it('does not accept a directory check for a created file', () => {
      const result = validatePlanQuality({ plan: createPlan('test -d src/x/index.ts') });

      expect(result).toEqual(expect.arrayContaining([
        expect.objectContaining({ ruleId: 'existence-check-required', message: expect.stringContaining('`test -f src/x/index.ts`') }),
      ]));
    });

    it('accepts a directory check for a created folder', () => {
      const result = validatePlanQuality({
        plan: {
          steps: [{ description: 'Create `src/x/` folder' }],
          verification: { targeted: [{ id: 'exists', run: 'test -d src/x/', policy: 'enforced' as const }] },
        },
      });

      expect(ruleIds(result)).not.toContain('existence-check-required');
    });

    it('requires presence and absence checks for a relocation', () => {
      const result = validatePlanQuality({ plan: relocatePlan('test -f src/new/a.ts') });

      expect(result).toEqual(expect.arrayContaining([
        expect.objectContaining({ ruleId: 'existence-check-required', message: expect.stringContaining('! test -e src/old/a.ts') }),
      ]));
    });

    it('does not require an existence check for an edit step that starts with Add', () => {
      const result = validatePlanQuality({
        plan: { steps: [{ description: 'Add `wf.config.ts` field to the schema' }] },
      });

      expect(ruleIds(result)).not.toContain('existence-check-required');
    });

    it('skips paths whose affectedFiles status is found', () => {
      const result = validatePlanQuality({
        plan: {
          ...createPlan(),
          affectedFiles: [{ filePath: 'wf/src/x/index.ts', status: 'found' }],
        },
        affectedRepositories: ['wf'],
      });

      expect(ruleIds(result)).not.toContain('existence-check-required');
    });

    it('does not accept a longer path as the existence check', () => {
      const result = validatePlanQuality({
        plan: {
          steps: [{ description: 'Create `src/a.ts` exporting the helper' }],
          verification: { targeted: [{ id: 'exists', run: 'test -f src/a.tsx', policy: 'enforced' as const }] },
        },
      });

      expect(result).toEqual(expect.arrayContaining([
        expect.objectContaining({ ruleId: 'existence-check-required', message: expect.stringContaining('src/a.ts') }),
      ]));
    });

    it('reports a legacy advisory rule for loaded plans', () => {
      const result = validatePlanQuality({ source: 'loaded', plan: createPlan() });

      expect(ruleIds(result)).toContain('legacy-existence-check');
      expect(ruleIds(result)).not.toContain('existence-check-required');
    });

    it.each([
      ['a created path', createPlan('test -f src/x/index.ts')],
      ['a relocation', relocatePlan('test -f src/new/a.ts && ! test -e src/old/a.ts')],
      ['a waived rule', createPlan(undefined, [{ id: 'existence-check-required', reason: 'tooling' }])],
    ])('accepts %s', (_name, plan) => {
      const result = validatePlanQuality({ plan });

      expect(ruleIds(result)).not.toContain('existence-check-required');
      expect(ruleIds(result)).not.toContain('legacy-existence-check');
    });

    it('accepts a directory check for an extensionless created path', () => {
      const result = validatePlanQuality({
        plan: {
          steps: [{ description: 'Create `bin/wf` launcher' }],
          verification: { targeted: [{ id: 'exists', run: 'test -d bin/wf', policy: 'enforced' as const }] },
        },
      });

      expect(ruleIds(result)).not.toContain('existence-check-required');
    });

    it('suggests a directory check for an extensionless created path', () => {
      const result = validatePlanQuality({
        plan: {
          steps: [{ description: 'Create `bin/wf` launcher' }],
          verification: { targeted: [] },
        },
      });

      expect(result).toEqual(expect.arrayContaining([
        expect.objectContaining({ ruleId: 'existence-check-required', message: expect.stringContaining('`test -d bin/wf`') }),
      ]));
    });
  });

  it('advises about missing ownership on loaded phases', () => {
    const result = validatePlanQuality({ source: 'loaded', plan: {
      steps: [{ description: 'First' }], phases: [{ label: 'Legacy', stepIndices: [0] }],
    } });

    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'legacy-phase-ownership' }),
    ]));
    expect(result.filter(violation => violation.ruleId === 'phase-ownership')).toEqual([]);
  });

  it.each(['', 'yarn lint', 'yarn test'])('rejects ineffective checkpoint %s without ownership', command => {
    const result = validatePlanQuality({ source: 'loaded', plan: {
      steps: [{ description: 'First' }], phases: [{ label: 'Legacy', stepIndices: [0], verifyAfter: [command] }],
      verification: {
        targeted: [{ id: 'test', run: 'yarn test', policy: 'enforced' }],
        waivers: [{ id: 'test', reason: 'unavailable' }],
      },
    } });

    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'legacy-phase-ownership' }),
      expect.objectContaining({ ruleId: 'phase-ownership', message: expect.stringContaining('unregistered') }),
    ]));
  });

  it.each(['Record', 'Capture', 'Snapshot'])('rejects %s workspace baseline before implementation', verb => {
    const result = validatePlanQuality({ plan: { verification: { targeted: [{
      id: 'baseline', run: 'git status', policy: 'enforced', reason: `${verb} workspace state before implementation`,
    }] } } });

    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'pre-implementation-observation' }),
    ]));
  });

  it('accepts a waived workspace observation', () => {
    const result = validatePlanQuality({ plan: { verification: {
      targeted: [{ id: 'baseline', run: 'git status', policy: 'enforced', reason: 'Record workspace state before implementation' }],
      waivers: [{ id: 'baseline', reason: 'not required' }],
    } } });

    expect(result.filter(item => item.ruleId === 'pre-implementation-observation')).toEqual([]);
  });

  it('asks for regeneration when a phase omits writable files or checkpoints', () => {
    const result = validatePlanQuality({ plan: {
      steps: [{ description: 'First' }], phases: [{ label: 'Legacy', stepIndices: [0] }],
    } });

    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'phase-ownership', message: expect.stringContaining('regenerate') }),
    ]));
  });

  it('rejects an impossible early-exit pattern on an enforced check', () => {
    const result = validatePlanQuality({ plan: { verification: { targeted: [{
      id: 'workspace-baseline', run: 'git status --short', policy: 'enforced', earlyExitPattern: '(?!)',
    }] } } });

    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: expect.stringContaining('earlyExitPattern') }),
    ]));
  });

  it('rejects enforced pre-implementation observations', () => {
    const result = validatePlanQuality({ plan: { verification: { targeted: [{
      id: 'workspace-baseline', run: 'git status --short', policy: 'enforced',
      reason: 'Record workspace state before implementation',
    }] } } });

    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: expect.stringContaining('observation') }),
    ]));
  });

  it('accepts snapshot tests as a prerequisite', () => {
    const result = validatePlanQuality({ plan: { verification: { targeted: [{
      id: 'snapshots', run: 'yarn test', policy: 'enforced', reason: 'Snapshot tests must pass before merge',
    }] } } });

    expect(result.filter(violation => violation.ruleId === 'pre-implementation-observation')).toEqual([]);
  });

  it.each([undefined, 'ERROR'])('accepts ordinary and genuine early-exit checks', earlyExitPattern => {
    const result = validatePlanQuality({ plan: { verification: { targeted: [{
      id: 'tests', run: 'yarn test', policy: 'enforced', earlyExitPattern,
      reason: 'Confirm the prerequisite test passes',
    }] } } });

    expect(result.filter(violation => [
      'impossible-early-exit', 'pre-implementation-observation',
    ].includes(violation.ruleId))).toEqual([]);
  });

  const repoName = 'wf';

  const mockTestInfra: TestInfraContext = {
    primary: 'node' as const,
    ecosystems: [
      {
        ecosystem: 'node' as const,
        nodeVersionMajor: 22,
        hasNodeTest: true,
        frameworks: ['jest'],
        scripts: {
          test: 'jest',
          'test:manual': 'ts-node -r tsconfig-paths/register run-manual-test.ts',
          lint: 'eslint "{src,apps,libs,test}/**/*.ts"',
        },
        allScriptNames: ['test', 'test:manual', 'lint'],
        testPatterns: {
          fileSuffix: '.spec' as const,
          mockPrefix: 'mock',
          mockFactoryPrefix: 'createMock',
          describeStyle: 'flat' as const,
          helperPaths: ['test/fixtures/sample-plan.json'],
          mockCleanup: { namespace: 'jest', method: 'restoreAllMocks' as const },
          diSetupPattern: 'testing-module' as const,
          errorHandlerExits: true,
        },
      },
    ],
  };

  const createTestInfraWithoutScripts = (): TestInfraContext => {
    const nodeInfra = mockTestInfra.ecosystems.find(
      (ecosystem): ecosystem is NodeInfra => ecosystem.ecosystem === 'node'
    );
    if (!nodeInfra) throw new Error('Expected node test infrastructure');

    return {
      ...mockTestInfra,
      ecosystems: [{ ...nodeInfra, scripts: {}, allScriptNames: [] }],
    };
  };

  it('returns no violations for an executable plan', () => {
    const result = validatePlanQuality({
      plan: {
        action: 'fix',
        summary: 'Tighten plan validation',
        estimatedComplexity: 'medium',
        steps: [
          { description: 'Rename AuthService to AuthSessionService in wf/src/auth/auth.service.ts.' },
          { description: 'Add wf/src/auth/auth.service.spec.ts using afterEach(() => jest.restoreAllMocks()) and createMockAuthRepository().' },
        ],
        affectedFiles: [`${repoName}/src/auth/auth.service.ts`],
        affectedRepositories: [repoName],
        verification: {
          targeted: [
            {
              id: 'manual-plan-validation',
              run: 'yarn test:manual -- test-issue-plan-validation',
              policy: 'enforced',
            },
          ],
          waivers: [{ id: 'needle-search-required', reason: 'not a term removal' }],
        },
      },
      affectedRepositories: [repoName],
      testInfra: mockTestInfra,
    });

    expect(result).toEqual([]);
  });

  it('flags rename steps without explicit replacement targets', () => {
    const result = validatePlanQuality({
      plan: {
        action: 'fix',
        summary: 'Rename auth service',
        estimatedComplexity: 'low',
        steps: [{ description: 'Rename AuthService in wf/src/auth/auth.service.ts.' }],
        affectedRepositories: [repoName],
        verification: { waivers: [{ id: 'needle-search-required', reason: 'not a term removal' }] },
      },
      affectedRepositories: [repoName],
      testInfra: mockTestInfra,
    });

    expect(result).toEqual([
      expect.objectContaining({
        ruleId: 'rename-target-required',
        message: expect.stringContaining('Rename AuthService'),
      }),
    ]);
  });

  it('flags rename steps that mention context but still omit the replacement target', () => {
    const result = validatePlanQuality({
      plan: {
        action: 'fix',
        summary: 'Rename auth service',
        estimatedComplexity: 'low',
        steps: [{ description: 'Rename AuthService as part of cleanup in wf/src/auth/auth.service.ts.' }],
        affectedRepositories: [repoName],
        verification: { waivers: [{ id: 'needle-search-required', reason: 'not a term removal' }] },
      },
      affectedRepositories: [repoName],
      testInfra: mockTestInfra,
    });

    expect(result).toEqual([
      expect.objectContaining({
        ruleId: 'rename-target-required',
        message: expect.stringContaining('Rename AuthService as part of cleanup'),
      }),
    ]);
  });

  it('flags verification commands outside the detected allowlist', () => {
    const result = validatePlanQuality({
      plan: {
        action: 'fix',
        summary: 'Use bad verification',
        estimatedComplexity: 'low',
        steps: [{ description: 'Inspect auth flow.' }],
        affectedRepositories: [repoName],
        verification: {
          targeted: [
            {
              id: 'non-allowlisted-command',
              run: 'yarn test:integration -- --bail',
              policy: 'enforced',
            },
          ],
        },
      },
      affectedRepositories: [repoName],
      testInfra: mockTestInfra,
    });

    expect(result).toEqual([
      expect.objectContaining({
        ruleId: 'verification-allowlist',
        message: expect.stringContaining('yarn test:integration -- --bail'),
      }),
    ]);
  });

  it.each(['npm', 'yarn', 'pnpm', 'bun'] as const)(
    'accepts commands formatted for %s through validation', packageManager => {
      const result = validatePlanQuality({
        plan: {
          verification: {
            targeted: [{
              id: 'runner-command',
              run: formatRunnerInvocation(packageManager, 'test:manual', 'x'),
              policy: 'enforced',
            }],
          },
        },
        testInfra: mockTestInfra,
      });

      expect(result).toEqual([]);
    }
  );

  it.each([
    ['npm', 'npm run test -- ...'],
    ['yarn', 'yarn test ...'],
    ['pnpm', 'pnpm run test ...'],
    ['bun', 'bun run test ...'],
  ] as const)('includes %s-specific repair forms in allowlist violations', (packageManager, expectedForm) => {
    const result = validatePlanQuality({
      plan: {
        verification: {
          targeted: [{ id: 'bad-runner-command', run: 'invalid command', policy: 'enforced' }],
        },
      },
      testInfra: mockTestInfra,
      packageManager,
    });

    expect(result).toEqual([
      expect.objectContaining({
        ruleId: 'verification-allowlist',
        message: expect.stringContaining(expectedForm),
      }),
    ]);
  });

  it('lists allowed script names when no package manager is available for repair guidance', () => {
    const result = validatePlanQuality({
      plan: { verification: { targeted: [{ id: 'bad-command', run: 'invalid command', policy: 'enforced' }] } },
      testInfra: mockTestInfra,
    });

    expect(result).toEqual([
      expect.objectContaining({ message: expect.stringContaining('Allowed scripts: test, test:manual, lint.') }),
    ]);
  });

  it('falls back to the inline node form when no scripts are detected', () => {
    const result = validatePlanQuality({
      plan: { verification: { targeted: [{ id: 'empty-scripts', run: 'invalid command', policy: 'enforced' }] } },
      testInfra: createTestInfraWithoutScripts(),
      packageManager: 'yarn',
    });

    expect(result).toEqual([
      expect.objectContaining({
        message: 'Verification command must match the detected allowlist: invalid command Allowed forms: node -e "...".',
      }),
    ]);
  });

  it('uses the inline-form guidance without a package manager when no scripts are detected', () => {
    const result = validatePlanQuality({
      plan: { verification: { targeted: [{ id: 'empty-scripts', run: 'invalid command', policy: 'enforced' }] } },
      testInfra: createTestInfraWithoutScripts(),
    });

    expect(result).toEqual([
      expect.objectContaining({
        message: 'Verification command must match the detected allowlist: invalid command Allowed inline form: node -e "...".',
      }),
    ]);
  });

  it('accepts allowlisted verification commands after normalizing a redundant repo-local cd prefix', () => {
    const result = validatePlanQuality({
      plan: {
        action: 'fix',
        summary: 'Use repo-local verification',
        estimatedComplexity: 'low',
        steps: [{ description: 'Inspect auth flow.' }],
        affectedRepositories: [repoName],
        verification: {
          targeted: [
            {
              id: 'repo-local-command',
              run: 'cd wf && npm run test:manual -- test-issue-plan-validation',
              policy: 'enforced',
            },
          ],
        },
      },
      affectedRepositories: [repoName],
      testInfra: mockTestInfra,
    });

    expect(result).toEqual([]);
  });

  describe.each([
    ['an existing found file object', [{ filePath: 'wf/src/auth/auth.service.test.ts', status: 'found' as const }], 'Edit wf/src/auth/auth.service.test.ts to cover the token path.', false],
    ['a plain string entry', ['wf/src/auth/auth.service.test.ts'], 'Edit wf/src/auth/auth.service.test.ts to cover the token path.', true],
    ['a new file object', [{ filePath: 'wf/src/auth/auth.service.test.ts', status: 'to-create' as const }], 'Edit wf/src/auth/auth.service.test.ts to cover the token path.', true],
    ['a bare extension from a glob', [{ filePath: 'wf/src/auth/auth.service.test.ts', status: 'found' as const }], 'Never add *.test.ts files to wf/src/auth.', true],
    ['a partial file name', [{ filePath: 'wf/src/auth/auth.service.test.ts', status: 'found' as const }], 'Edit service.test.ts to cover the token path.', true],
  ])('test-file-suffix with %s', (_label, affectedFiles, stepDesc, expectFlag) => {
    it(expectFlag ? 'flags the wrong suffix' : 'exempts the wrong suffix', () => {
      const result = validatePlanQuality({
        plan: {
          steps: [{ description: stepDesc }],
          affectedFiles,
        },
        testInfra: mockTestInfra,
      });
      const ruleIds = result.map(v => v.ruleId);
      expect(ruleIds.includes('test-file-suffix')).toBe(expectFlag);
    });
  });

  it('flags a later wrong-suffix name when the first one is a found file', () => {
    const result = validatePlanQuality({
      plan: {
        steps: [{ description: 'Edit wf/src/auth/auth.service.test.ts and wf/src/auth/other.test.ts accordingly.' }],
        affectedFiles: [{ filePath: 'wf/src/auth/auth.service.test.ts', status: 'found' as const }],
      },
      testInfra: mockTestInfra,
    });
    const ruleIds = result.map(v => v.ruleId);
    expect(ruleIds.includes('test-file-suffix')).toBe(true);
  });

  it('flags test guidance that contradicts detected conventions', () => {
    const result = validatePlanQuality({
      plan: {
        action: 'fix',
        summary: 'Use conflicting test conventions',
        estimatedComplexity: 'medium',
        steps: [
          { description: 'Add wf/src/auth/auth.service.test.ts with afterEach(() => jest.resetAllMocks()) and createFakeAuthRepository().' },
        ],
        affectedRepositories: [repoName],
      },
      affectedRepositories: [repoName],
      testInfra: mockTestInfra,
    });

    expect(result).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ruleId: 'test-file-suffix',
        }),
        expect.objectContaining({
          ruleId: 'mock-cleanup-convention',
        }),
        expect.objectContaining({
          ruleId: 'mock-factory-prefix',
        }),
      ])
    );
  });

  it('flags inline allowlist paths not in affectedFiles', () => {
    const result = validatePlanQuality({
      plan: {
        action: 'feature',
        summary: 'Add config',
        estimatedComplexity: 'low',
        steps: [{ description: 'Add config fields' }],
        affectedFiles: [
          { filePath: `${repoName}/src/config/configuration.ts`, status: 'found' },
          { filePath: `${repoName}/src/factory.ts`, status: 'to-create' },
        ],
        affectedRepositories: [repoName],
        verification: {
          targeted: [
            {
              id: 'no-secrets',
              run: `node -e "const allowed = ['src/config/configuration.ts', 'src/factory.ts', 'src/factory.spec.ts']; console.log('OK')"`,
              policy: 'enforced',
            },
          ],
        },
      },
      affectedRepositories: [repoName],
      testInfra: mockTestInfra,
    });

    expect(result).toEqual([
      expect.objectContaining({
        ruleId: 'verification-inline-allowlist-drift',
        message: expect.stringContaining('src/factory.spec.ts'),
      }),
    ]);
  });

  it('passes when all inline allowlist paths are in affectedFiles', () => {
    const result = validatePlanQuality({
      plan: {
        action: 'feature',
        summary: 'Add config',
        estimatedComplexity: 'low',
        steps: [{ description: 'Add config fields' }],
        affectedFiles: [
          { filePath: `${repoName}/src/config/configuration.ts`, status: 'found' },
          { filePath: `${repoName}/src/factory.ts`, status: 'to-create' },
          { filePath: `${repoName}/src/factory.spec.ts`, status: 'to-create' },
        ],
        affectedRepositories: [repoName],
        verification: {
          targeted: [
            {
              id: 'no-secrets',
              run: `node -e "const allowed = ['src/config/configuration.ts', 'src/factory.ts', 'src/factory.spec.ts']; console.log('OK')"`,
              policy: 'enforced',
            },
          ],
        },
      },
      affectedRepositories: [repoName],
      testInfra: mockTestInfra,
    });

    const driftViolations = result.filter(v => v.ruleId === 'verification-inline-allowlist-drift');
    expect(driftViolations).toEqual([]);
  });

  it('skips inline allowlist drift check when affectedFiles is empty', () => {
    const result = validatePlanQuality({
      plan: {
        action: 'feature',
        summary: 'Add config',
        estimatedComplexity: 'low',
        steps: [{ description: 'Add config fields' }],
        affectedRepositories: [repoName],
        verification: {
          targeted: [
            {
              id: 'no-secrets',
              run: `node -e "const allowed = ['src/config/configuration.ts']; console.log('OK')"`,
              policy: 'enforced',
            },
          ],
        },
      },
      affectedRepositories: [repoName],
      testInfra: mockTestInfra,
    });

    const driftViolations = result.filter(v => v.ruleId === 'verification-inline-allowlist-drift');
    expect(driftViolations).toEqual([]);
  });

  it('ignores non-inline verification commands for allowlist drift', () => {
    const result = validatePlanQuality({
      plan: {
        action: 'feature',
        summary: 'Add config',
        estimatedComplexity: 'low',
        steps: [{ description: 'Add config fields' }],
        affectedFiles: [{ filePath: `${repoName}/src/config.ts`, status: 'found' }],
        affectedRepositories: [repoName],
        verification: {
          targeted: [
            {
              id: 'unit-tests',
              run: 'yarn test -- src/config.spec.ts',
              policy: 'enforced',
            },
          ],
        },
      },
      affectedRepositories: [repoName],
      testInfra: mockTestInfra,
    });

    const driftViolations = result.filter(v => v.ruleId === 'verification-inline-allowlist-drift');
    expect(driftViolations).toEqual([]);
  });

  it('flags vi.resetAllMocks when convention is vi.restoreAllMocks', () => {
    const result = validatePlanQuality({
      plan: {
        action: 'fix',
        summary: 'Add vitest test',
        estimatedComplexity: 'low',
        steps: [{ description: 'Add test with afterEach(() => vi.resetAllMocks()).' }],
        affectedRepositories: [repoName],
      },
      affectedRepositories: [repoName],
      testInfra: {
        ...mockTestInfra,
        ecosystems: [{
          ...(mockTestInfra.ecosystems[0] as NodeInfra),
          frameworks: ['vitest'] as NodeInfra['frameworks'],
          testPatterns: {
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
            ...(mockTestInfra.ecosystems[0] as NodeInfra).testPatterns!,
            mockCleanup: { namespace: 'vi', method: 'restoreAllMocks' as const },
          },
        }],
      },
    });

    expect(result).toEqual([
      expect.objectContaining({ ruleId: 'mock-cleanup-convention' }),
    ]);
  });
});

describe('createPlanQualityError', () => {
  it('formats rule ids and repair guidance in one error message', () => {
    const error = createPlanQualityError([
      {
        ruleId: 'rename-target-required',
        message: 'Step 1 must name the replacement target.',
      },
      {
        ruleId: 'verification-allowlist',
        message: 'Use an allowed verification command form.',
      },
    ]);

    expect(error.message).toContain('Generated plan failed quality checks');
    expect(error.message).toContain('[rename-target-required]');
    expect(error.message).toContain('[verification-allowlist]');
  });
});

describe('validatePlanQuality with skillRules', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('accepts arbitrary string ruleIds from skill rules', () => {
    const result = validatePlanQuality({
      plan: { steps: [{ description: 'Do work' }] },
      skillRules: [{ ruleId: 'skill:custom-rule', validate: () => ['violation message'] }],
    });

    expect(result).toEqual([
      { ruleId: 'skill:custom-rule', message: 'violation message' },
    ]);
  });

  it('merges skill violations with built-in violations', () => {
    const result = validatePlanQuality({
      plan: {
        steps: [{ description: 'Rename AuthService in wf/src/auth.ts.' }],
      },
      affectedRepositories: ['wf'],
      skillRules: [{ ruleId: 'custom-skill-rule', validate: () => ['skill says no'] }],
    });

    const ruleIds = result.map(v => v.ruleId);
    expect(ruleIds).toContain('rename-target-required');
    expect(ruleIds).toContain('custom-skill-rule');
  });

  it('deduplicates identical skill violations via uniqueViolations', () => {
    const duplicateRule = {
      ruleId: 'dupe-rule',
      validate: () => ['same message', 'same message'],
    };

    const result = validatePlanQuality({
      plan: { steps: [{ description: 'Clean step' }] },
      skillRules: [duplicateRule],
    });

    const dupes = result.filter(v => v.ruleId === 'dupe-rule');
    expect(dupes).toHaveLength(1);
  });

  it('returns no skill violations when skillRules is empty', () => {
    const result = validatePlanQuality({
      plan: { steps: [{ description: 'Clean step' }] },
      skillRules: [],
    });

    expect(result).toEqual([]);
  });

  it('returns no violations when skillRules is omitted', () => {
    const result = validatePlanQuality({
      plan: { steps: [{ description: 'Clean step' }] },
    });

    expect(result).toEqual([]);
  });
});

const terraformTestInfra: TestInfraContext = {
  ecosystems: [{ ecosystem: 'terraform', hasTfFiles: true, hasBackendConfig: false }],
  primary: 'terraform',
};

describe('validatePlanQuality — terraform-fmt-scope', () => {
  const repos = ['wf'];
  const makeParams = (
    run: string,
    affectedFiles?: Parameters<typeof validatePlanQuality>[0]['plan']['affectedFiles'],
  ): Parameters<typeof validatePlanQuality>[0] => ({
    plan: {
      verification: { targeted: [{ id: 'tf-fmt', run, policy: 'enforced' }] },
      ...(affectedFiles === undefined ? {} : { affectedFiles }),
    },
    affectedRepositories: repos,
    testInfra: terraformTestInfra,
  });

  const fmtViolations = (params: Parameters<typeof validatePlanQuality>[0]) =>
    validatePlanQuality(params).filter(v => v.ruleId === 'terraform-fmt-scope');

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('accepts terraform fmt -check main.tf with affectedFiles string entry', () => {
    expect(fmtViolations(makeParams('terraform fmt -check main.tf', ['main.tf']))).toHaveLength(0);
  });

  it('accepts FileEntry-object affectedFiles', () => {
    expect(fmtViolations(makeParams('terraform fmt -check main.tf', [{ filePath: 'main.tf', status: 'found' }]))).toHaveLength(0);
  });

  it('accepts cd-prefixed command with repo-stripped affectedFiles', () => {
    const params = makeParams('cd wf && terraform fmt -check main.tf', ['wf/main.tf']);
    expect(fmtViolations(params)).toHaveLength(0);
  });

  it('accepts quoted path token', () => {
    expect(fmtViolations(makeParams('terraform fmt -check "main.tf"', ['main.tf']))).toHaveLength(0);
  });

  it('accepts dotslash-prefixed path token', () => {
    expect(fmtViolations(makeParams('terraform fmt -check ./main.tf', ['main.tf']))).toHaveLength(0);
  });

  it('accepts multi-file fmt when all files planned', () => {
    expect(fmtViolations(makeParams('terraform fmt -check a.tf b.tf', ['a.tf', 'b.tf']))).toHaveLength(0);
  });

  it('does not flag terraform validate or terraform plan', () => {
    const params: Parameters<typeof validatePlanQuality>[0] = {
      plan: {
        verification: {
          targeted: [
            { id: 'val', run: 'terraform validate', policy: 'enforced' },
            { id: 'plan', run: 'terraform plan -target=module.foo', policy: 'enforced' },
          ],
        },
        affectedFiles: ['main.tf'],
      },
      affectedRepositories: repos,
      testInfra: terraformTestInfra,
    };
    expect(fmtViolations(params)).toHaveLength(0);
  });

  it('accepts chained command with fmt first — validate segment not treated as path', () => {
    expect(fmtViolations(makeParams('terraform fmt -check main.tf && terraform validate', ['main.tf']))).toHaveLength(0);
  });

  it('accepts flag-value forms: -check=true -list=false -diff', () => {
    expect(fmtViolations(makeParams('terraform fmt -check=true -list=false -diff main.tf', ['main.tf']))).toHaveLength(0);
  });

  it('accepts redirection tokens: 2>&1 not treated as path', () => {
    expect(fmtViolations(makeParams('terraform fmt -check main.tf 2>&1', ['main.tf']))).toHaveLength(0);
  });

  it('flags bare terraform fmt -check with no file args', () => {
    const violations = fmtViolations(makeParams('terraform fmt -check', ['main.tf']));
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('list affected files explicitly');
  });

  it('flags -recursive flag', () => {
    const violations = fmtViolations(makeParams('terraform fmt -recursive main.tf', ['main.tf']));
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('-recursive');
  });

  it('flags --recursive flag', () => {
    const violations = fmtViolations(makeParams('terraform fmt --recursive main.tf', ['main.tf']));
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('-recursive');
  });

  it('flags missing -check (mutating form)', () => {
    const violations = fmtViolations(makeParams('terraform fmt main.tf', ['main.tf']));
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('-check');
  });

  it('flags -check=false as missing -check', () => {
    const violations = fmtViolations(makeParams('terraform fmt -check=false main.tf', ['main.tf']));
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('-check');
  });

  it('flags stdin dash token as no file args', () => {
    const violations = fmtViolations(makeParams('terraform fmt -check -', ['main.tf']));
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('list affected files explicitly');
  });

  it('flags directory arg (no .tf/.tfvars extension)', () => {
    const violations = fmtViolations(makeParams('terraform fmt -check modules/foo', ['main.tf']));
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('directories');
  });

  it('flags chained validate && fmt -recursive (fmt second)', () => {
    const violations = fmtViolations(makeParams('terraform validate && terraform fmt -recursive', ['main.tf']));
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('-recursive');
  });

  it('structural checks still fire when affectedFiles absent', () => {
    const violations = fmtViolations(makeParams('terraform fmt -recursive'));
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('-recursive');
  });

  it('flags file not in affectedFiles', () => {
    const violations = fmtViolations(makeParams('terraform fmt -check other.tf', ['main.tf']));
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('other.tf');
    expect(violations[0].message).toContain('tf-fmt');
  });

  it('flags only orphaned file in multi-file fmt', () => {
    const violations = fmtViolations(makeParams('terraform fmt -check main.tf other.tf', ['main.tf']));
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('other.tf');
  });

  it('skips membership check when affectedFiles empty', () => {
    const params: Parameters<typeof validatePlanQuality>[0] = {
      plan: {
        verification: { targeted: [{ id: 'tf-fmt', run: 'terraform fmt -check main.tf', policy: 'enforced' }] },
        affectedFiles: [],
      },
      affectedRepositories: repos,
      testInfra: terraformTestInfra,
    };
    expect(fmtViolations(params)).toHaveLength(0);
  });
});

describe('formatPlanQualityViolations', () => {
  let originalColumnsDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalColumnsDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalColumnsDescriptor) {
      Object.defineProperty(process.stdout, 'columns', originalColumnsDescriptor);
    }
  });

  it('(a) splits tag from message and includes both as substrings', () => {
    const violations = ['[rename-target-required] Step 1 must name the target.'];
    const output = formatPlanQualityViolations(violations, 'Test header');
    expect(output).toContain('[rename-target-required]');
    expect(output).toContain('Step 1 must name the target.');
  });

  it('(b) prepends header with warning icon', () => {
    const violations = ['[test-rule] A message.'];
    const output = formatPlanQualityViolations(violations, 'My header');
    expect(output).toMatch(/^⚠ My header:/);
  });

  it('(c) separates multiple violations with blank line', () => {
    const violations = [
      '[rule-one] First violation.',
      '[rule-two] Second violation.',
    ];
    const output = formatPlanQualityViolations(violations, 'Test');
    expect(output).toContain('\n\n');
    const parts = output.split('\n\n');
    expect(parts.length).toBeGreaterThanOrEqual(2);
  });

  it('(d) wraps long body at narrow terminal width', () => {
    Object.defineProperty(process.stdout, 'columns', { value: 40, configurable: true });
    const longBody = 'This is a very long message that should definitely wrap at a narrow terminal width like 40 characters';
    const violations = [`[test-tag] ${longBody}`];
    const output = formatPlanQualityViolations(violations, 'Test');
    const lines = output.split('\n');
    expect(lines.length).toBeGreaterThan(2);
  });

  it('(e) indents continuation lines by tag.length + 3 spaces', () => {
    Object.defineProperty(process.stdout, 'columns', { value: 40, configurable: true });
    const tag = 'rename-target-required';
    const longBody = 'Word that wraps to the next line because the terminal is very narrow';
    const violations = [`[${tag}] ${longBody}`];
    const output = formatPlanQualityViolations(violations, 'Test');
    const lines = output.split('\n');
    expect(lines.length).toBeGreaterThan(2);
    const expectedIndent = ' '.repeat(tag.length + 3);
    const lastLine = lines.at(-1);
    expect(lastLine).toMatch(new RegExp(`^ {${tag.length + 3}}`));
  });

  it('(f) handles malformed input without tag prefix', () => {
    const violations = ['No tag prefix here, just a message.'];
    const output = formatPlanQualityViolations(violations, 'Test');
    expect(output).toContain('No tag prefix here');
    expect(output).toContain('message.');
  });

  it('(g) treats embedded newline as hard break', () => {
    const violations = ['[test-rule] Line one\nLine two'];
    const output = formatPlanQualityViolations(violations, 'Test');
    expect(output).toContain('Line one');
    expect(output).toContain('Line two');
    const lineArray = output.split('\n');
    expect(lineArray.length).toBeGreaterThan(2);
  });

  it('(h) falls back to width 100 when process.stdout.columns is undefined', () => {
    Object.defineProperty(process.stdout, 'columns', { value: undefined, configurable: true });
    const violations = ['[test-rule] This is a message that should wrap at default width.'];
    const output = formatPlanQualityViolations(violations, 'Test');
    expect(output).toContain('[test-rule]');
  });
});

describe('validatePlanQuality — needle-search-required', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('buildNeedleSearchCommand', () => {
    it('returns the bare form for a shell-safe term', () => {
      expect(buildNeedleSearchCommand('OLD_FLAG')).toBe("bash -c '! git grep -I -i -q -F OLD_FLAG'");
    });

    it('double-quotes an unsafe term and backslash-escapes its specials', () => {
      expect(buildNeedleSearchCommand('a "b" $c \\d `e`')).toBe(
        String.raw`bash -c '! git grep -I -i -q -F -e "a \"b\" \$c \\d \`e\`"'`,
      );
    });

    it('returns the quoted placeholder command for <term>', () => {
      expect(buildNeedleSearchCommand('<term>')).toBe('bash -c \'! git grep -I -i -q -F -e "<term>"\'');
    });
  });

  const removalStep = 'Delete the `NUXT_POWERREVIEWS` env vars from wf/src/config/env.ts.';
  const needleViolations = (plan: Parameters<typeof validatePlanQuality>[0]['plan']) =>
    validatePlanQuality({ plan }).filter(v => v.ruleId === 'needle-search-required');

  const targeted = (run: string) => ({
    targeted: [{ id: 'needle', run, policy: 'enforced' as const, reason: 'zero matches' }],
  });

  it('flags a removal step with no zero-match command', () => {
    expect(needleViolations({ steps: [{ description: removalStep }] })).toHaveLength(1);
  });

  it('passes a negated case-insensitive git grep', () => {
    expect(needleViolations({
      steps: [{ description: removalStep }], verification: targeted('! git grep -I -i -q -F NUXT_POWERREVIEWS'),
    })).toEqual([]);
  });

  it('flags a command without -i', () => {
    expect(needleViolations({
      steps: [{ description: removalStep }], verification: targeted('! git grep -I -q -F NUXT_POWERREVIEWS'),
    })).toHaveLength(1);
  });

  it('flags a command that uses word-boundary patterns', () => {
    expect(needleViolations({
      steps: [{ description: removalStep }], verification: targeted("! grep -rniE '\\bpowerreviews\\b' ."),
    })).toHaveLength(1);
  });

  it('is suppressed by a matching waiver', () => {
    expect(needleViolations({
      steps: [{ description: removalStep }],
      verification: { waivers: [{ id: 'needle-search-required', reason: 'ADR keeps the old name' }] },
    })).toEqual([]);
  });

  it('ignores steps without removal or replacement verbs', () => {
    expect(needleViolations({ steps: [{ description: 'Add a spec for the parser in wf/src/parser.spec.ts.' }] })).toEqual([]);
  });

  it('recommended bash -c form satisfies the needle rule and the verification allowlist together', () => {
    const testInfra: TestInfraContext = {
      primary: 'node',
      ecosystems: [{
        ecosystem: 'node' as const, nodeVersionMajor: 22, hasNodeTest: true, frameworks: ['jest'],
        scripts: { test: 'jest' }, allScriptNames: ['test'],
        testPatterns: {
          fileSuffix: '.spec' as const, mockPrefix: 'mock', mockFactoryPrefix: 'createMock',
          describeStyle: 'flat' as const, helperPaths: [], mockCleanup: { namespace: 'jest', method: 'restoreAllMocks' as const },
          diSetupPattern: 'testing-module' as const, errorHandlerExits: true,
        },
      }],
    };
    const violations = validatePlanQuality({
      plan: { steps: [{ description: removalStep }], verification: targeted("bash -c '! git grep -I -i -q -F NUXT_POWERREVIEWS'") },
      testInfra,
    });
    expect(violations).toEqual([]);
  });
});

describe('validatePlanQuality — shell-unsafe-verification-command', () => {
  const shellViolations = (run: string) =>
    validatePlanQuality({
      plan: {
        steps: [{ description: 'Add the release command to wf/package.json.' }],
        verification: { targeted: [{ id: 'hook-check', run, policy: 'enforced' as const, reason: 'hook regex' }] },
      },
    }).filter(v => v.ruleId === 'shell-unsafe-verification-command');

  it('flags a double-quoted bash -c command with an unescaped command substitution', () => {
    const violations = shellViolations(
      'bash -c "f=$(mktemp) && echo \'chore(release): Set version to 0.1.0\' > $f && sh .lefthook/commit-msg/validate-conventional-commit.sh $f"',
    );

    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('hook-check');
    expect(violations[0].message).toContain('single quotes');
  });

  it('flags a double-quoted sh -c command with an unescaped variable', () => {
    expect(shellViolations('sh -c "echo $HOME"')).toHaveLength(1);
  });

  it('passes a single-quoted payload with shell variables', () => {
    expect(shellViolations("bash -c 'f=$(mktemp) && echo ok > $f'")).toEqual([]);
  });

  it('passes a double-quoted payload whose dollars are escaped', () => {
    expect(shellViolations('bash -c "f=\\$(mktemp) && echo ok > \\$f"')).toEqual([]);
  });

  it('passes a double-quoted payload without shell expansion', () => {
    expect(shellViolations('bash -c "yarn release --dry-run"')).toEqual([]);
  });

  it('ignores commands that are not inline shell invocations', () => {
    expect(shellViolations('yarn test src/a.spec.ts')).toEqual([]);
  });
});

describe('validatePlanQuality — test-call-assertion-required', () => {
  const callViolations = (plan: Parameters<typeof validatePlanQuality>[0]['plan']) =>
    validatePlanQuality({ plan }).filter(v => v.ruleId === 'test-call-assertion-required');

  it('flags a spec step that mentions a mock without a call assertion', () => {
    const step = 'Add wf/src/reader.spec.ts that uses real temp files or a mocked `fs.readFileSync`.';
    const violations = callViolations({ steps: [{ description: step }] });
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('Step 1');
  });

  it('passes when the step asserts the call count', () => {
    const step = 'Add wf/src/reader.spec.ts with a mocked `fs.readFileSync`; assert `toHaveBeenCalledTimes(1)`.';
    expect(callViolations({ steps: [{ description: step }] })).toEqual([]);
  });

  it('does not flag cleanup and factory wording', () => {
    const step = 'Add wf/src/auth.spec.ts using `afterEach(() => jest.restoreAllMocks())` and '
      + '`createMockAuthRepository()` to check the returned token.';
    expect(callViolations({ steps: [{ description: step }] })).toEqual([]);
  });

  it('still flags a step that says invoked by the controller without a call assertion', () => {
    const step = 'Add wf/src/ctl.spec.ts with a mock service that is invoked by the controller.';
    expect(callViolations({ steps: [{ description: step }] })).toHaveLength(1);
  });

  it('passes when the step asserts the collaborator is never called', () => {
    const step = 'Add wf/src/guard.spec.ts with a mocked `notifier`; assert it is never called on empty input.';
    expect(callViolations({ steps: [{ description: step }] })).toEqual([]);
  });

  it.each([
    'Create src/a.spec.ts: uses no mocks.',
    'Create src/a.spec.ts: uses no mocked collaborator.',
    'Create src/a.spec.ts: nothing is mocked.',
    'Create src/a.spec.ts: The specs mock nothing.',
    'Create src/a.spec.ts: Pure function, no mocks.',
    'Create src/a.spec.ts: there are no mocks.',
    'Create src/a.spec.ts: no internal collaborator mocked.',
    'Create src/a.spec.ts: the adapter is not mocked.',
    'Create src/a.spec.ts without mocking.',
  ])('does not flag a negated mention of mocks: %s', step => {
    const ruleIds = callViolations({ steps: [{ description: step }] }).map(v => v.ruleId);
    expect(ruleIds).not.toContain('test-call-assertion-required');
  });

  it.each([
    'Create src/a.spec.ts with no network calls and the adapter mocked.',
    'Create src/a.spec.ts with no retries so adapter mocked.',
    'Create src/a.spec.ts: mocks nothing but the adapter is mocked.',
    'Edit src/a.spec.ts so the real `locales` array is not replaced by the mock locales assigned near line 2603.',
  ])('still flags a real mock beside a negated phrase: %s', step => {
    const ruleIds = callViolations({ steps: [{ description: step }] }).map(v => v.ruleId);
    expect(ruleIds).toContain('test-call-assertion-required');
  });

  it('ignores steps that name no spec file', () => {
    expect(callViolations({ steps: [{ description: 'Introduce a mock adapter in wf/src/adapter.ts.' }] })).toEqual([]);
  });

  it('is suppressed by a matching waiver', () => {
    const step = 'Add wf/src/reader.spec.ts that uses a mocked `fs.readFileSync`.';
    expect(callViolations({
      steps: [{ description: step }],
      verification: { waivers: [{ id: 'test-call-assertion-required', reason: 'output-only check' }] },
    })).toEqual([]);
  });
});

describe('validatePlanQuality — precise triggers', () => {
  const violationsFor = (ruleId: string, plan: Parameters<typeof validatePlanQuality>[0]['plan']) =>
    validatePlanQuality({ plan }).filter(v => v.ruleId === ruleId);
  const renameViolations = (description: string, verification?: Parameters<typeof validatePlanQuality>[0]['plan']['verification']) =>
    violationsFor('rename-target-required', { steps: [{ description }], verification });

  it.each([
    'Rename nothing in src/a.ts',
    'Keep the helper as it was before the refactor',
    'Rename `A` → `B` in src/a.ts',
    'Rename `A` -> `B` in src/a.ts',
  ])('does not flag the replacement-target rule for: %s', step => {
    expect(renameViolations(step)).toEqual([]);
  });

  it.each([
    'Move there',
    'Move here',
  ])('flags a bare imperative relocation: %s', step => {
    expect(renameViolations(step)).toHaveLength(1);
  });

  it('accepts the planner prompt relocation example', () => {
    const example = /Move `[^`]+` to `[^`]+`/.exec(planStepPrinciples);
    expect(example).not.toBeNull();
    if (!example) return;
    expect(renameViolations(example[0])).toEqual([]);
  });

  it('suppresses the replacement-target rule with a waiver', () => {
    const verification = { waivers: [{ id: 'rename-target-required', reason: 'target is in the ticket' }] };
    expect(renameViolations('Rename the helper function', verification)).toEqual([]);
  });

  it('gives a ready replacement-target sentence and names the waiver', () => {
    const [violation] = renameViolations('Rename AuthService in src/a.ts');
    expect(violation.message).toContain('Rename `Old` to `New` in <path>');
    expect(violation.message).toContain('rename-target-required');
  });

  it('does not run the needle rule for an edit-only step', () => {
    expect(violationsFor('needle-search-required', {
      steps: [{ description: 'Edit src/a.ts to add a parameter' }],
    })).toEqual([]);
  });

  it('runs the needle rule for a removal step naming a backticked term and quotes the term in the command', () => {
    const [violation] = violationsFor('needle-search-required', {
      steps: [{ description: 'Remove `OLD_FLAG` from src/a.ts' }],
    });
    expect(violation.message).toContain('`OLD_FLAG`');
    expect(violation.message).toContain("bash -c '! git grep -I -i -q -F OLD_FLAG'");
  });

  it.each([
    ['Update the spec in src/a.spec.ts with mock inputs for the parser', 0],
    ['Write src/a.spec.ts using jest.fn for the client', 1],
    ['Write src/a.spec.ts using jest.fn for the client; the client was called after the act step', 0],
    ['Write src/a.spec.ts using jest.fn for the client; the client is asserted called after the act step', 0],
  ])('call-assertion rule for "%s" yields %i violations', (description, count) => {
    expect(violationsFor('test-call-assertion-required', { steps: [{ description }] })).toHaveLength(count);
  });

  it.each([
    ['Write src/a.spec.ts with mock inputs for the parser and assert the parsed output', 0],
    ['Write src/a.spec.ts using jest.fn for the client, with the client asserted called after the act step', 0],
    ['Write src/a.spec.ts using jest.fn for the client and the client was called once', 0],
  ])('call-assertion rule for the issue input "%s" yields %i violations', (description, count) => {
    const violations = violationsFor('test-call-assertion-required', { steps: [{ description }] });
    expect(violations.map(v => v.ruleId)).toEqual(Array(count).fill('test-call-assertion-required'));
    expect(violations.map(v => v.message)).toEqual([]);
  });

  it('quotes only the matched clause in the replacement-target message', () => {
    const violations = renameViolations('Rename AuthService in src/auth.ts. Then run the build for the repo.');
    expect(violations.map(v => v.ruleId)).toEqual(['rename-target-required']);
    expect(violations[0].message).toContain('Rename AuthService in src/auth.ts');
    expect(violations[0].message).not.toContain('Then run the build');
  });

  it('does not run the needle rule for an unbackticked update step', () => {
    const violations = validatePlanQuality({ plan: { steps: [{ description: 'Update the parser in src/a.ts' }] } });
    expect(violations.map(v => v.ruleId)).not.toContain('needle-search-required');
    expect(violations.filter(v => v.ruleId === 'needle-search-required').map(v => v.message)).toEqual([]);
  });

  it('gives a ready call-assertion sentence', () => {
    const [violation] = violationsFor('test-call-assertion-required', {
      steps: [{ description: 'Write src/a.spec.ts using jest.fn for the client' }],
    });
    expect(violation.ruleId).toBe('test-call-assertion-required');
    expect(violation.message).toContain('jest.fn');
    expect(violation.message).toContain('Assert the collaborator was called after the act step');
  });

  it.each([
    'Rename LegacyGuard to `SharedAuthGuard` in src/a.ts',
    'Replace the timeout literal with `DEFAULT_TIMEOUT` in src/a.ts',
  ])('does not run the needle rule when the only backticked span is the replacement: %s', description => {
    expect(violationsFor('needle-search-required', { steps: [{ description }] })).toEqual([]);
  });

  it.each([
    ['Rename `LegacyGuard` to `SharedAuthGuard` in src/a.ts', 'LegacyGuard', 'SharedAuthGuard'],
    ['Replace `OLD_TIMEOUT` with `DEFAULT_TIMEOUT` in src/a.ts', 'OLD_TIMEOUT', 'DEFAULT_TIMEOUT'],
    ['Delete in src/config/env.ts the `OLD_FLAG` var', 'OLD_FLAG', 'env.ts`'],
  ])('names the removed term for "%s"', (description, removed, other) => {
    const violations = violationsFor('needle-search-required', { steps: [{ description }] });
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain(`\`${removed}\``);
    expect(violations[0].message).toContain(`bash -c '! git grep -I -i -q -F ${removed}'`);
    expect(violations[0].message).not.toContain(other);
  });

  it('names every flagged step and term in one needle violation', () => {
    const violations = violationsFor('needle-search-required', {
      steps: [{ description: 'Remove `A` from src/a.ts' }, { description: 'Delete `B` from src/b.ts' }],
    });
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('step 1 (`A`)');
    expect(violations[0].message).toContain('step 2 (`B`)');
    expect(violations[0].message).toContain("bash -c '! git grep -I -i -q -F A'");
    expect(violations[0].message).toContain("bash -c '! git grep -I -i -q -F B'");
  });

  it.each([
    ['Remove `--legacy flag` from src/a.ts', '--legacy flag', '-F --legacy flag'],
    ["Remove `it's` from src/a.ts", "it's", "-F it's"],
  ])('offers only the quoted placeholder command for the unsafe term in "%s"', (description, term, rawCommand) => {
    const violations = violationsFor('needle-search-required', { steps: [{ description }] });
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain(`step 1 (\`${term}\`)`);
    expect(violations[0].message).toContain('`bash -c \'! git grep -I -i -q -F -e "<term>"\'`');
    expect(violations[0].message).toContain('quoting each term for the shell');
    expect(violations[0].message).not.toContain(rawCommand);
  });

  it('checks the second removal verb in a step', () => {
    const violations = violationsFor('needle-search-required', {
      steps: [{ description: 'Replace the literal with `X` and remove `OLD` from src/a.ts' }],
    });
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('step 1 (`OLD`)');
    expect(violations[0].message).not.toContain('(`X`)');
  });

  it('names both terms when one step removes two things', () => {
    const violations = violationsFor('needle-search-required', {
      steps: [{ description: 'Delete `A` and drop `B` from src/a.ts' }],
    });
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('step 1 (`A`)');
    expect(violations[0].message).toContain('step 1 (`B`)');
  });

  it.each([
    'The loader removes `OLD_KEY` from src/a.ts',
    'Deleting `OLD_KEY` from src/a.ts',
  ])('flags the inflected removal verb in "%s"', description => {
    const violations = violationsFor('needle-search-required', { steps: [{ description }] });
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('step 1 (`OLD_KEY`)');
  });

  it.each([
    'Edit `src/delete-user.ts` and `src/b.ts` to add a parameter',
    'Edit src/delete-user.ts and `src/b.ts` to add a parameter',
    'Add `cache.delete()` coverage and `cache.has()` checks to src/cache.spec.ts',
    'Run yarn delete:cache and edit `src/b.ts`',
  ])('does not run the needle rule for a verb inside an identifier: %s', description => {
    expect(violationsFor('needle-search-required', { steps: [{ description }] })).toEqual([]);
  });

  it('flags only the prose removal when an identifier also contains a removal verb', () => {
    const violations = violationsFor('needle-search-required', {
      steps: [{ description: 'Edit src/delete-user.ts, then remove `OLD_FLAG` from src/a.ts' }],
    });
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('step 1 (`OLD_FLAG`)');
    expect(violations[0].message).not.toContain('step 1 (` and `)');
    expect(violations[0].message).not.toContain('(`src/b.ts`)');
  });

  it('names every flagged step and mock in one call-assertion violation', () => {
    const violations = violationsFor('test-call-assertion-required', {
      steps: [
        { description: 'Write src/a.spec.ts using jest.fn for the client' },
        { description: 'Write src/b.spec.ts using a stub for the server' },
      ],
    });
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('Step 1 (`jest.fn`)');
    expect(violations[0].message).toContain('step 2 (`stub`)');
  });

  it.each([
    'The loader removed `OLD_KEY` from src/a.ts',
    'Deleted `OLD_KEY` from src/a.ts',
    'Dropped `OLD_KEY` from src/a.ts',
    'Replaced `OLD_KEY` with `NEW_KEY` in src/a.ts',
  ])('flags the past-tense removal verb in "%s"', description => {
    const violations = violationsFor('needle-search-required', { steps: [{ description }] });
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('step 1 (`OLD_KEY`)');
    expect(violations[0].message).not.toContain('NEW_KEY');
  });

  it('does not run the needle rule for an unbackticked removal term by design', () => {
    expect(violationsFor('needle-search-required', {
      steps: [{ description: 'Remove NUXT_POWERREVIEWS from src/env.ts' }],
    })).toEqual([]);
  });

  it.each([
    ['Delete `A` and `B` from src/a.ts', ['A', 'B']],
    ['Delete `A`, `B` and `C` from src/a.ts', ['A', 'B', 'C']],
    ['Remove `A`, `B`, or `C` from src/a.ts', ['A', 'B', 'C']],
  ])('names every listed term after one verb in "%s"', (description, terms) => {
    const violations = violationsFor('needle-search-required', { steps: [{ description }] });
    expect(violations).toHaveLength(1);
    for (const term of terms) {
      expect(violations[0].message).toContain(`step 1 (\`${term}\`)`);
      expect(violations[0].message).toContain(`bash -c '! git grep -I -i -q -F ${term}'`);
    }
  });

  it.each([
    '`oldName` is replaced by `newName` in src/a.ts',
    '`oldName` was deleted from src/a.ts',
  ])('checks the subject of the passive removal in "%s"', description => {
    const violations = violationsFor('needle-search-required', { steps: [{ description }] });
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('step 1 (`oldName`)');
    expect(violations[0].message).not.toContain('newName');
  });

  it('checks the removed term after an earlier "to" in the clause', () => {
    const violations = violationsFor('needle-search-required', {
      steps: [{ description: 'Replace the call to `oldFn` with `newFn` in src/a.ts' }],
    });
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('step 1 (`oldFn`)');
    expect(violations[0].message).not.toContain('newFn');
  });

  it('checks a backticked term that contains a separator word', () => {
    const violations = violationsFor('needle-search-required', {
      steps: [{ description: 'Remove `fetch with retry` from src/a.ts' }],
    });
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('step 1 (`fetch with retry`)');
    expect(violations[0].message).toContain('-e "<term>"');
  });

  it('does not chain a backticked location after "from" as a removed term', () => {
    const violations = violationsFor('needle-search-required', {
      steps: [{ description: 'Remove `OLD_FLAG` from `src/a.ts`' }],
    });
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('step 1 (`OLD_FLAG`)');
    expect(violations[0].message).not.toContain('(`src/a.ts`)');
  });

  it.each([
    'Renamed AuthService in src/a.ts',
    'Renames AuthService in src/a.ts',
    'Renaming AuthService in src/a.ts',
    'Moved the helper in src/a.ts',
    'Move the helper in src/a.ts.',
    'Refactor by step 2.',
    'Refactor by step order.',
  ])('flags the inflected verb without a target: %s', description => {
    expect(renameViolations(description).map(v => v.ruleId)).toEqual(['rename-target-required']);
  });

  it.each([
    'Renamed `A` to `B` in src/a.ts',
    'Moves `a.ts` into `lib/a.ts`',
    'Move src/a.ts to src/lib/a.ts',
  ])('accepts the inflected verb with a target: %s', description => {
    expect(renameViolations(description)).toEqual([]);
  });

  it('does not accept a to from the following sentence as the target', () => {
    const violations = renameViolations('Rename AuthService. Then run the build to verify.');
    expect(violations.map(v => v.ruleId)).toEqual(['rename-target-required']);
    expect(violations[0].message).toContain('"Rename AuthService"');
    expect(violations[0].message).not.toContain('to verify');
  });

  it('accepts a named target in a later sentence', () => {
    expect(renameViolations('Rename the helper. The new name is `readSkillContent`.')).toEqual([]);
  });
});

describe('validatePlanQualityWithLookups', () => {
  it.each([
    ["! git grep -F -q 'term with spaces,=@'", 'term with spaces,=@'],
    ["bash -c \"! git grep -F -q 'term with spaces'\"", 'term with spaces'],
    ["cd . && ! git grep -F -q 'name=value'", 'name=value'],
    ["! git grep -e '-leading'", '-leading'],
    ["! git grep -F -q 'a;b'", 'a;b'],
    ["! git grep -F -q 'a$b'", 'a$b'],
    [String.raw`! git grep -F -q 'a\b'`, String.raw`a\b`],
    ["sh -c \"! git grep -F -q 'sh literal'\"", 'sh literal'],
  ])('inspects a literal search: %s', async (run, term) => {
    const mockGit = jest.mocked(execFileSync);
    mockGit.mockReset();
    mockGit.mockReturnValue(Buffer.from(''));
    const result = await validatePlanQualityWithLookups({ repoDir: '/repo', plan: { verification: { targeted: [{
      id: 'literal', run, policy: 'enforced',
    }] } } });

    expect(mockGit).toHaveBeenCalledTimes(1);
    expect(mockGit.mock.calls[0][1]).toContain(term);
    expect(result.filter(item => item.ruleId.startsWith('search-scope'))).toEqual([]);
  });

  it.each(['! grep -q term', '! rg term', '! git grep -q term | cat', '! git grep -q $TERM',
    '! git grep -q term; echo done', '! git grep --unknown term', '! git grep -q $(printf term)',
    '! git grep -q term > output'])('advises without executing %s', async run => {
    const mockGit = jest.mocked(execFileSync);
    mockGit.mockReset();
    const result = await validatePlanQualityWithLookups({ repoDir: '/repo', plan: { verification: { targeted: [{
      id: 'unsupported', run, policy: 'enforced',
    }] } } });

    expect(mockGit).not.toHaveBeenCalled();
    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'search-scope-uninspected', message: expect.stringContaining('incomplete') }),
    ]));
  });
  it('advises when a negated git search has no pattern', async () => {
    const mockGit = jest.mocked(execFileSync);
    mockGit.mockReset();
    const result = await validatePlanQualityWithLookups({ repoDir: '/repo', plan: { verification: { targeted: [{
      id: 'empty-search', run: '! git grep', policy: 'enforced',
    }] } } });

    expect(mockGit).not.toHaveBeenCalled();
    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'search-scope-uninspected', message: expect.stringContaining('empty-search') }),
    ]));
  });
  it('does not inspect file metadata when no search needs inspection', async () => {
    const mockStat = jest.spyOn(require('node:fs'), 'statSync').mockImplementation(() => {
      throw new Error('unexpected metadata lookup');
    });
    const result = await validatePlanQualityWithLookups({ repoDir: '/repo', plan: { affectedFiles: ['src/a.ts'] } });

    expect(mockStat).not.toHaveBeenCalled();
    expect(result.filter(item => item.ruleId === 'search-scope-uninspected')).toEqual([]);
  });
  it('does not execute unquoted shell glob expansion', async () => {
    const mockGit = jest.mocked(execFileSync);
    mockGit.mockReset();
    const result = await validatePlanQualityWithLookups({ repoDir: '/repo', plan: { verification: { targeted: [{
      id: 'glob', run: '! git grep -q foo*', policy: 'enforced',
    }] } } });

    expect(mockGit).not.toHaveBeenCalled();
    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'search-scope-uninspected', message: expect.stringContaining('glob') }),
    ]));
  });

  it('accepts matches under a declared directory', async () => {
    const mockGit = jest.mocked(execFileSync);
    mockGit.mockReset();
    mockGit.mockReturnValue(Buffer.from('src/feature/file.ts\0'));
    const result = await validatePlanQualityWithLookups({ repoDir: '/repo', plan: {
      affectedFiles: ['src/feature/'], verification: { targeted: [{
        id: 'search', run: '! git grep -q stale', policy: 'enforced',
      }] },
    } });

    expect(mockGit).toHaveBeenCalled();
    expect(result.filter(item => item.ruleId === 'search-scope')).toEqual([]);
  });

  it.each([
    ['other/src/a.ts', 'src/a.ts'],
    ['repo/src/feature/', 'src/feature-extra/file.ts'],
    [{ filePath: 'other/src/a.ts', status: 'found' as const }, 'src/a.ts'],
    ['repo/src/missing.ts', 'src/missing.ts/child'],
  ])('keeps %s from authorizing %s', async (entry, match) => {
    const mockGit = jest.mocked(execFileSync);
    mockGit.mockReset();
    mockGit.mockReturnValue(Buffer.from(`${match}\0`));
    const result = await validatePlanQualityWithLookups({ repoDir: '/repo', affectedRepositories: ['repo', 'other'], plan: {
      affectedFiles: [entry], verification: { targeted: [{ id: 'search', run: '! git grep -q stale', policy: 'enforced' }] },
    } });

    expect(mockGit).toHaveBeenCalled();
    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'search-scope', message: expect.stringContaining(match) }),
    ]));
  });

  it('reports unexpected directory metadata errors', async () => {
    const mockStat = jest.spyOn(require('node:fs'), 'statSync').mockImplementation(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    const result = await validatePlanQualityWithLookups({ repoDir: '/repo', plan: {
      affectedFiles: ['src/a.ts'], verification: { targeted: [{ id: 'search', run: '! git grep -q stale', policy: 'enforced' }] },
    } });

    expect(mockStat).toHaveBeenCalled();
    expect(mockStat.mock.calls[0][0]).toBe('/repo/src/a.ts');
    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'search-scope-uninspected', message: expect.stringContaining('permission denied') }),
    ]));
    expect(result.find(item => item.ruleId === 'search-scope-uninspected')?.message).toContain('search:');
    expect(result.find(item => item.ruleId === 'search-scope-uninspected')?.message).toContain('git grep');
  });
  it('does not inspect a search assigned to another repository', async () => {
    const mockGit = jest.mocked(execFileSync);
    mockGit.mockReset();
    const result = await validatePlanQualityWithLookups({
      repoDir: '/repo', affectedRepositories: ['repo', 'other'],
      plan: { verification: { targeted: [{
        id: 'other-search', repo: 'other', run: '! git grep -q stale', policy: 'enforced',
      }] } },
    });

    expect(mockGit).not.toHaveBeenCalled();
    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ ruleId: 'search-scope-uninspected', message: expect.stringContaining('other-search') }),
    ]));
    expect(result.find(item => item.ruleId === 'search-scope-uninspected')?.message).toContain('git grep');
  });
  it('preserves quoted git search operands and no-index', async () => {
    const mockGit = jest.mocked(execFileSync);
    mockGit.mockReset();
    mockGit.mockReturnValue(Buffer.from(''));
    const result = await validatePlanQualityWithLookups({ repoDir: '/repo', plan: { verification: { targeted: [{
      id: 'search', run: "! git grep --no-index -q -e '-q'", policy: 'enforced',
    }] } } });

    expect(mockGit).toHaveBeenCalled();
    expect(mockGit.mock.calls[0][1]).toEqual(['grep', '-l', '-z', '--no-index', '-e', '-q']);
    expect(result.filter(item => item.ruleId === 'search-scope')).toEqual([]);
  });
  const mockClusterLookup = jest.mocked(findConfigReadClusters);
  const plan = {
    steps: [{ description: 'Read `stages.implement.provider` and `ai.stages.plan.provider` in one helper.' }],
    affectedFiles: ['src/helper.ts'],
  };

  afterEach(() => {
    jest.restoreAllMocks();
    mockClusterLookup.mockReset();
  });

  it('skips the duplicate-resolver lookup when repoDir is absent', async () => {
    const result = await validatePlanQualityWithLookups({ plan });

    expect(result.some(violation => violation.ruleId === 'duplicate-resolver')).toBe(false);
    expect(mockClusterLookup).toHaveBeenCalledTimes(0);
  });

  it('reports one duplicate-resolver violation when the lookup finds an existing cluster', async () => {
    mockClusterLookup.mockResolvedValue([{ file: 'src/existing.ts', line: 10, count: 2 }]);

    const result = await validatePlanQualityWithLookups({ plan, repoDir: '/repo' });

    expect(result.filter(violation => violation.ruleId === 'duplicate-resolver')).toHaveLength(1);
    expect(mockClusterLookup).toHaveBeenCalledTimes(1);
    expect(mockClusterLookup.mock.calls[0][0]).toBe('/repo');
  });

  it('reports search matches outside editable scope', async () => {
    const mockGit = jest.mocked(execFileSync);
    mockGit.mockReset();
    mockGit.mockReturnValue(Buffer.from('src/in-scope.ts\0docs/outside.md\0'));

    const result = await validatePlanQualityWithLookups({
      repoDir: '/repo',
      plan: {
        steps: [{ description: 'Update the feature.' }],
        affectedFiles: ['src/in-scope.ts'],
        affectedFilesContext: ['docs/outside.md'],
        verification: { targeted: [{ id: 'stale-search', run: "bash -c '! git grep -i -q -F oldterm'", policy: 'enforced' }] },
      },
    });

    expect(mockGit).toHaveBeenCalled();
    expect(mockGit.mock.calls[0][0]).toBe('git');
    expect(result).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: expect.stringContaining('docs/outside.md') }),
    ]));
  });

  it('normalizes repository-prefixed file objects and reports every missing match', async () => {
    const mockGit = jest.mocked(execFileSync);
    mockGit.mockReset();
    mockGit.mockReturnValue(Buffer.from('src/in-scope.ts\0docs/one.md\0docs/two.md\0'));

    const result = await validatePlanQualityWithLookups({
      repoDir: '/repo', affectedRepositories: ['repo'],
      plan: {
        affectedFiles: [{ filePath: 'repo/src/in-scope.ts', status: 'found' }],
        verification: { targeted: [{
          id: 'stale-search', run: "bash -c '! git grep -i -q -F oldterm'", policy: 'enforced',
        }] },
      },
    });

    expect(mockGit).toHaveBeenCalled();
    const diagnostics = result.filter(violation => violation.ruleId === 'search-scope').map(item => item.message).join('\n');
    expect(diagnostics).toContain('stale-search');
    expect(diagnostics).toContain('docs/one.md');
    expect(diagnostics).toContain('docs/two.md');
    expect(diagnostics).not.toContain('src/in-scope.ts');
  });

  it.each([
    [1, false],
    [128, true],
  ])('distinguishes git exit %i from a search failure', async (status, reportsFailure) => {
    const mockGit = jest.mocked(execFileSync);
    const mockLog = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => {});
    mockGit.mockReset();
    mockGit.mockImplementation(() => {
      throw Object.assign(new Error('git failed'), { status });
    });

    const result = await validatePlanQualityWithLookups({
      repoDir: '/repo',
      plan: { verification: { targeted: [
        { id: 'stale-search', run: "bash -c '! git grep -i -q -F oldterm'", policy: 'enforced' },
      ] } },
    });

    expect(mockGit).toHaveBeenCalled();
    expect(result.some(violation => violation.message.includes('git search failed'))).toBe(reportsFailure);
    expect(mockLog).toHaveBeenCalled();
    expect(mockLog.mock.calls.some(call => call[0] === 'WARN' && String(call[1]).includes('git-search.failed')))
      .toBe(reportsFailure);
  });

  it('does not run a waived search', async () => {
    const mockGit = jest.mocked(execFileSync);
    mockGit.mockReset();

    const result = await validatePlanQualityWithLookups({
      repoDir: '/repo',
      plan: { verification: {
        targeted: [{ id: 'stale-search', run: "bash -c '! git grep -i -q -F oldterm'", policy: 'enforced' }],
        waivers: [{ id: 'stale-search', reason: 'covered elsewhere' }],
      } },
    });

    expect(mockGit).not.toHaveBeenCalled();
    expect(result.some(violation => violation.ruleId === 'search-scope')).toBe(false);
  });
});

describe('reportPlanQualityViolations', () => {
  afterEach(() => jest.restoreAllMocks());

  it('prints the formatted block to the terminal and each violation to the file log', () => {
    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const appendSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
    const violations = ['[rule-one] First violation.', '[rule-two] Second violation.'];

    reportPlanQualityViolations(violations, 'Plan quality violations (retrying with feedback)');

    expect(consoleSpy).toHaveBeenCalledTimes(1);
    expect(consoleSpy.mock.calls[0][0]).toMatch(/^⚠ Plan quality violations \(retrying with feedback\):/);
    expect(appendSpy.mock.calls).toEqual([
      ['WARN', '⚠ Plan quality violations (retrying with feedback):', 'plan-quality'],
      ['WARN', '  [rule-one] First violation.', 'plan-quality'],
      ['WARN', '  [rule-two] Second violation.', 'plan-quality'],
    ]);
  });
});
