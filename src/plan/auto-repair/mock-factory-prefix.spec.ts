import type { ResolutionPlan } from '../../common/types/ai.schema';
import type { TestInfraContext } from '../../common/types/detection.schema';
import { validatePlanQuality } from '../../common/utils/plan-quality';
import { repairMockFactoryPrefix } from './mock-factory-prefix';

const createMockTestInfra = (mockFactoryPrefix: string | null): TestInfraContext => ({
  primary: 'node',
  ecosystems: [{
    ecosystem: 'node', nodeVersionMajor: 20, hasNodeTest: false, frameworks: ['jest'],
    scripts: {}, allScriptNames: [],
    testPatterns: {
      fileSuffix: '.spec', mockPrefix: 'mock', mockFactoryPrefix, describeStyle: 'nested',
      helperPaths: [], mockCleanup: null, diSetupPattern: null, errorHandlerExits: false,
    },
  }],
});

const createMockPlan = (description: string): ResolutionPlan => ({
  action: 'fix',
  summary: 'Fix order handler',
  steps: [{ description, intent: 'createOrderMock(' }],
  verification: { targeted: [{ id: 'run', run: 'yarn createOrderMock(', policy: 'enforced' }] },
  estimatedComplexity: 'low',
});

describe('repairMockFactoryPrefix', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('when a description holds a mismatched Mock factory', () => {
    const testInfra = createMockTestInfra('createMock');

    it('rewrites createOrderMock( to createMockOrder(', () => {
      const repaired = repairMockFactoryPrefix(createMockPlan('Build the fixture with createOrderMock(input)'), testInfra);

      expect(repaired.steps[0].description).toBe('Build the fixture with createMockOrder(input)');
    });

    it('clears the mock-factory-prefix violation', () => {
      const repaired = repairMockFactoryPrefix(createMockPlan('Build the fixture with createOrderMock(input)'), testInfra);

      const ruleIds = validatePlanQuality({ plan: repaired, testInfra }).map(v => v.ruleId);

      expect(ruleIds).not.toContain('mock-factory-prefix');
    });

    it.each([
      'Build with xcreateOrderMock(input)',
      'Build with createdOrderMock(input)',
    ])('leaves a non-matching identifier alone: %s', description => {
      const plan = createMockPlan(description);

      expect(repairMockFactoryPrefix(plan, testInfra)).toBe(plan);
    });

    it.each(['createOrderStub(', 'createOrderFake(', 'createOrderSpy('])('leaves %s alone', factory => {
      const plan = createMockPlan(`Build with ${factory}input)`);

      expect(repairMockFactoryPrefix(plan, testInfra)).toBe(plan);
    });

    it('leaves an identifier that already starts with createMock alone', () => {
      const repaired = repairMockFactoryPrefix(
        createMockPlan('Use createOrderMock(input) and createMockOrderMock(other)'), testInfra,
      );

      expect(repaired.steps[0].description).toBe('Use createMockOrder(input) and createMockOrderMock(other)');
    });

    it('leaves a path-shaped match under src/test alone', () => {
      const plan = createMockPlan('Edit src/test/createOrderMock.ts to add the case');

      const repaired = repairMockFactoryPrefix(plan, testInfra);

      expect(repaired).toBe(plan);
      expect(repaired.steps[0].intent).toBe('createOrderMock(');
      expect(repaired.verification?.targeted?.[0].run).toBe('yarn createOrderMock(');
    });

    it('leaves a match after a slash alone but rewrites a call elsewhere in the description', () => {
      const repaired = repairMockFactoryPrefix(
        createMockPlan('Load fixtures/createOrderMock then call createOrderMock(input)'), testInfra,
      );

      expect(repaired.steps[0].description).toBe('Load fixtures/createOrderMock then call createMockOrder(input)');
    });

    it.each(['createOrderMockFactory(', 'createOrderMocks('])('leaves %s alone', factory => {
      const plan = createMockPlan(`Build with ${factory}input)`);

      expect(repairMockFactoryPrefix(plan, testInfra)).toBe(plan);
    });

    it('keeps a partial repair visible to re-validation', () => {
      const repaired = repairMockFactoryPrefix(
        createMockPlan('Use createOrderMock(input) and createOrderStub(other)'), testInfra,
      );

      const ruleIds = validatePlanQuality({ plan: repaired, testInfra }).map(v => v.ruleId);

      expect(repaired.steps[0].description).toContain('createMockOrder(');
      expect(repaired.steps[0].description).toContain('createOrderStub(');
      expect(ruleIds).toContain('mock-factory-prefix');
    });

    it('leaves step intents and verification runs untouched', () => {
      const repaired = repairMockFactoryPrefix(createMockPlan('Build with createOrderMock(input)'), testInfra);

      expect(repaired.steps[0].intent).toBe('createOrderMock(');
      expect(repaired.verification?.targeted?.[0].run).toBe('yarn createOrderMock(');
    });

    it('yields an equal plan on a second call', () => {
      const once = repairMockFactoryPrefix(createMockPlan('Build with createOrderMock(input)'), testInfra);

      expect(repairMockFactoryPrefix(once, testInfra)).toEqual(once);
    });
  });

  describe('when the detected prefix is not createMock', () => {
    it.each([null, 'makeMock'])('returns the same plan reference for prefix %s', prefix => {
      const plan = createMockPlan('Build with createOrderMock(input)');

      expect(repairMockFactoryPrefix(plan, createMockTestInfra(prefix))).toBe(plan);
    });

    it('returns the same plan reference without test infra', () => {
      const plan = createMockPlan('Build with createOrderMock(input)');

      expect(repairMockFactoryPrefix(plan, undefined)).toBe(plan);
    });
  });
});
