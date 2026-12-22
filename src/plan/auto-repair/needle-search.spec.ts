import { execFileSync } from 'node:child_process';
import * as logFileWriter from '../../common/logger/log-file-writer';
import type { ResolutionPlan } from '../../common/types/ai.schema';
import { validatePlanQuality, validatePlanQualityWithLookups } from '../../common/utils/plan-quality';
import { repairNeedleSearch } from './needle-search';

jest.mock('node:child_process', () => ({ ...jest.requireActual('node:child_process'), execFileSync: jest.fn() }));
jest.mock('../../common/utils/find-existing-resolvers');

const createMockPlan = (description: string, targeted: NonNullable<ResolutionPlan['verification']>['targeted'] = []): ResolutionPlan => ({
  action: 'fix',
  summary: 'Remove stale code',
  steps: [{ description }],
  verification: { targeted },
  estimatedComplexity: 'low',
});

describe('repairNeedleSearch', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('when a step deletes a backticked term', () => {
    it('appends an enforced negated git grep for a term needing quoting', () => {
      const plan = createMockPlan('Delete `createOrderSchema.parse(body)` from the handler');

      const repaired = repairNeedleSearch(plan);

      expect(repaired.verification?.targeted).toHaveLength(1);
      expect(repaired.verification?.targeted?.[0]).toMatchObject({
        id: expect.stringMatching(/^needle-/),
        run: `bash -c '! git grep -I -i -q -F -e "createOrderSchema.parse(body)"'`,
        policy: 'enforced',
      });
    });

    it('uses the bare form for a shell-safe term', () => {
      const repaired = repairNeedleSearch(createMockPlan('Remove `OLD_FLAG` from the config'));

      expect(repaired.verification?.targeted?.[0].run).toBe(`bash -c '! git grep -I -i -q -F OLD_FLAG'`);
    });

    it.each([
      ['$HOME', 'Remove `$HOME` from the config'],
      ['a"b', 'Remove `a"b` from the config'],
      ['a\\d', 'Remove `a\\d` from the config'],
    ])('skips a term holding %s and returns the same plan', (_term, description) => {
      const plan = createMockPlan(description);

      const repaired = repairNeedleSearch(plan);

      expect(repaired).toBe(plan);
      expect(validatePlanQuality({ plan: repaired }).map(v => v.ruleId)).toContain('needle-search-required');
    });

    it('skips a term holding a single quote and returns the same plan', () => {
      const plan = createMockPlan("Remove `it's` from the config");

      expect(repairNeedleSearch(plan)).toBe(plan);
    });

    it('avoids existing ids when numbering new entries', () => {
      const existing = { id: 'needle-1', run: 'yarn test', policy: 'enforced' as const };

      const repaired = repairNeedleSearch(createMockPlan('Remove `OLD_FLAG` from the config', [existing]));

      expect(repaired.verification?.targeted?.map(entry => entry.id)).toEqual(['needle-1', 'needle-2']);
    });
  });

  describe('when the old term is part of its new name', () => {
    it.each([
      ['Rename `Foo` to `FooBar` in src/a.ts'],
      ['Replace `Config` with `AppConfig` in src/b.ts'],
    ])('returns the same plan for "%s"', description => {
      const plan = createMockPlan(description);

      expect(repairNeedleSearch(plan)).toBe(plan);
    });

    it('still appends a grep when the new name does not contain the old term', () => {
      const repaired = repairNeedleSearch(createMockPlan('Rename `OLD_FLAG` to `NEW_FLAG`'));

      expect(repaired.verification?.targeted).toHaveLength(1);
      expect(repaired.verification?.targeted?.[0].run).toBe(`bash -c '! git grep -I -i -q -F OLD_FLAG'`);
    });

    it('returns the same plan when the new name differs only in letter case', () => {
      const plan = createMockPlan('Rename `Foo` to `foo` in src/a.ts');

      expect(repairNeedleSearch(plan)).toBe(plan);
    });

    it('reads the rename target per sentence', () => {
      const repaired = repairNeedleSearch(createMockPlan('Delete `Foo` from a.ts. Rename `Bar` to `FooBar` in b.ts'));

      expect(repaired.verification?.targeted).toHaveLength(1);
      expect(repaired.verification?.targeted?.[0].run).toBe(`bash -c '! git grep -I -i -q -F Foo'`);
    });

    it('leaves the needle rule violation for the AI retry', () => {
      const repaired = repairNeedleSearch(createMockPlan('Rename `Foo` to `FooBar` in src/a.ts'));

      expect(validatePlanQuality({ plan: repaired }).map(v => v.ruleId)).toContain('needle-search-required');
    });
  });

  describe('when ids and commands are constrained by the rule', () => {
    it('avoids waiver ids when numbering new entries', () => {
      const plan: ResolutionPlan = {
        ...createMockPlan('Remove `OLD_FLAG` from the config'),
        verification: { targeted: [], waivers: [{ id: 'needle-1', reason: 'Not applicable here' }] },
      };

      const repaired = repairNeedleSearch(plan);

      expect(repaired.verification?.targeted?.map(entry => entry.id)).toEqual(['needle-2']);
    });

    it('skips a term holding a backslash, whose escaped run would still carry a rejected \\b', () => {
      const plan = createMockPlan('Remove `\\bfoo` from the config');

      const repaired = repairNeedleSearch(plan);
      const ruleIds = validatePlanQuality({ plan: repaired }).map(v => v.ruleId);

      expect(repaired).toBe(plan);
      expect(ruleIds).toContain('needle-search-required');
    });
  });

  describe('when the repaired plan is inspected against a repository', () => {
    it('inspects the repaired term without a scope or needle violation', async () => {
      jest.mocked(execFileSync).mockReturnValue(Buffer.from(''));
      const logSpy = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
      const repaired = repairNeedleSearch(createMockPlan('Delete `createOrderSchema.parse(body)` from the handler'));

      const violations = await validatePlanQualityWithLookups({ repoDir: '/repo', plan: repaired });

      const ruleIds = violations.map(v => v.ruleId);
      expect(ruleIds).not.toContain('search-scope-uninspected');
      expect(ruleIds).not.toContain('needle-search-required');
      expect(execFileSync).toHaveBeenCalled();
      expect(jest.mocked(execFileSync).mock.calls[0][1]).toContain('createOrderSchema.parse(body)');
      expect(logSpy).toHaveBeenCalled();
    });
  });

  describe('when repeated', () => {
    it('appends nothing on a second call', () => {
      const once = repairNeedleSearch(createMockPlan('Remove `OLD_FLAG` from the config'));

      expect(repairNeedleSearch(once)).toBe(once);
    });

    it('does not duplicate a command that already exists', () => {
      const existing = { id: 'mine', run: `bash -c '! git grep -I -i -q -F OLD_FLAG'`, policy: 'enforced' as const };
      const plan = createMockPlan('Remove `OLD_FLAG` from the config', [existing]);

      expect(repairNeedleSearch(plan)).toBe(plan);
    });
  });
});
