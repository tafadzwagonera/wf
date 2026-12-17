import {
  fileStatusSchema,
  planModelOutputSchema,
  planRiskModelOutputSchema,
  planRiskSchema,
  resolutionPlanSchema,
} from './ai.schema';

const createMockStructuredPlanOutput = () => ({
  action: 'feature',
  summary: 'Centralize interactive CLI skills',
  steps: [{ description: 'Add taxonomy manifest' }, { description: 'Add sync script', intent: null }],
  affectedFiles: ['src/skills/skill-taxonomy.ts'],
  affectedFilesContext: null,
  affectedRepositories: null,
  newRepositories: null,
  risks: null,
  verification: {
    targeted: [
      {
        id: 'unit-tests',
        run: 'yarn test src/skills/skill-taxonomy.spec.ts',
        policy: 'enforced',
        reason: null,
        earlyExitPattern: null,
        repo: null,
      },
    ],
    waivers: null,
  },
  provider: null,
  source: null,
  timestamp: null,
  phases: [
    {
      label: 'Implement',
      stepIndices: [0, 1],
      verifyAfter: null,
    },
  ],
});

describe('planModelOutputSchema', () => {
  afterEach(() => jest.restoreAllMocks());

  it('preserves phase file ownership', () => {
    const input = createMockStructuredPlanOutput();
    const plan = planModelOutputSchema.parse({
      ...input, phases: [{ label: 'Implement', stepIndices: [0, 1], filePaths: ['src/skills/skill-taxonomy.ts'] }],
    });

    expect(plan.phases?.[0]).toMatchObject({ filePaths: ['src/skills/skill-taxonomy.ts'] });
  });

  it('normalizes null phase file ownership', () => {
    const input = createMockStructuredPlanOutput();
    const plan = planModelOutputSchema.parse({
      ...input, phases: [{ label: 'Implement', stepIndices: [0], filePaths: null }],
    });

    expect(plan.phases?.[0]).not.toHaveProperty('filePaths', null);
  });
  describe('when the model emits null for optional fields (strict structured-output normalization)', () => {
    it('parses the payload instead of rejecting it', () => {
      expect(() => planModelOutputSchema.parse(createMockStructuredPlanOutput())).not.toThrow();
    });

    it('strips top-level nulls to undefined', () => {
      const plan = planModelOutputSchema.parse(createMockStructuredPlanOutput());

      expect(plan.provider).toBeUndefined();
      expect(plan.source).toBeUndefined();
      expect(plan.timestamp).toBeUndefined();
      expect(plan.risks).toBeUndefined();
    });

    it('strips nested nulls inside verification steps and phases', () => {
      const plan = planModelOutputSchema.parse(createMockStructuredPlanOutput());

      expect(plan.verification?.targeted?.[0]?.earlyExitPattern).toBeUndefined();
      expect(plan.verification?.targeted?.[0]?.reason).toBeUndefined();
      expect(plan.verification?.targeted?.[0]?.repo).toBeUndefined();
      expect(plan.verification?.waivers).toBeUndefined();
      expect(plan.phases?.[0]?.verifyAfter).toBeUndefined();
    });
  });
});

describe('planModelOutputSchema steps', () => {
  it('parses steps carrying a description and an intent', () => {
    const plan = planModelOutputSchema.parse({
      ...createMockStructuredPlanOutput(),
      steps: [{ description: 'Rename AuthGuard', intent: 'guard.ts declares SharedAuthGuard' }],
    });

    expect(plan.steps).toEqual([{ description: 'Rename AuthGuard', intent: 'guard.ts declares SharedAuthGuard' }]);
  });

  it('strips a null intent to undefined', () => {
    const plan = planModelOutputSchema.parse(createMockStructuredPlanOutput());

    expect(plan.steps[1].intent).toBeUndefined();
  });

  it('rejects flat string steps', () => {
    const result = planModelOutputSchema.safeParse({
      ...createMockStructuredPlanOutput(),
      steps: ['Add taxonomy manifest'],
    });

    expect(result.success).toBe(false);
  });

  it('drops a legacy stepIntents field', () => {
    const plan = planModelOutputSchema.parse({
      ...createMockStructuredPlanOutput(),
      stepIntents: ['goal', null],
    });

    expect('stepIntents' in plan).toBe(false);
  });

  it('accepts combined steps in resolutionPlanSchema', () => {
    const result = resolutionPlanSchema.safeParse({
      ...createMockStructuredPlanOutput(),
      estimatedComplexity: 'low',
    });

    expect(result.success).toBe(true);
  });
});

describe('fileStatusSchema', () => {
  it('accepts to-delete', () => {
    expect(fileStatusSchema.parse('to-delete')).toBe('to-delete');
  });
});

describe('planRiskSchema risk', () => {
  it.each([[0.5], [undefined], [null]])('accepts risk %s', risk => {
    expect(planRiskSchema.safeParse({ description: 'd', severity: 'high', risk }).success).toBe(true);
  });

  it('rejects risk above 1', () => {
    expect(planRiskSchema.safeParse({ description: 'd', severity: 'high', risk: 1.5 }).success).toBe(false);
  });
});

describe('planRiskSchema evidence', () => {
  it('accepts citations with and without a note', () => {
    const result = planRiskSchema.parse({
      description: 'd',
      severity: 'high',
      evidence: [{ file: 'src/a.ts', line: 3, note: 'n' }, { file: 'src/b.ts', line: 4 }],
    });

    expect(result.evidence).toEqual([{ file: 'src/a.ts', line: 3, note: 'n' }, { file: 'src/b.ts', line: 4 }]);
  });

  it('treats null evidence as undefined', () => {
    expect(planRiskSchema.parse({ description: 'd', severity: 'high', evidence: null }).evidence).toBeUndefined();
  });

  it('rejects a citation missing line', () => {
    expect(
      planRiskSchema.safeParse({ description: 'd', severity: 'high', evidence: [{ file: 'src/a.ts' }] }).success
    ).toBe(false);
  });

  it('still accepts plan output with risks carrying no evidence', () => {
    const plan = planModelOutputSchema.parse({
      action: 'fix',
      summary: 's',
      steps: [{ description: 'x' }],
      risks: [{ description: 'd', severity: 'low' }],
    });

    expect(plan.risks?.[0].evidence).toBeUndefined();
  });
});

describe('plan risk wf-set fields', () => {
  const riskInput = {
    description: 'd',
    severity: 'high',
    entryPointTrace: [{ file: 'src/a.ts', line: 3, quote: 'x' }],
    unverified: true,
    evidenceDemotion: 'medium',
  };

  it('planRiskSchema keeps entryPointTrace, unverified and evidenceDemotion', () => {
    const result = planRiskSchema.parse(riskInput);

    expect(result.entryPointTrace).toEqual([{ file: 'src/a.ts', line: 3, quote: 'x' }]);
    expect(result.unverified).toBe(true);
    expect(result.evidenceDemotion).toBe('medium');
  });

  it('planRiskModelOutputSchema keeps entryPointTrace but drops unverified and evidenceDemotion', () => {
    const result: Record<string, unknown> = planRiskModelOutputSchema.parse(riskInput);

    expect(result.entryPointTrace).toEqual([{ file: 'src/a.ts', line: 3, quote: 'x' }]);
    expect(result.unverified).toBeUndefined();
    expect(result.evidenceDemotion).toBeUndefined();
  });

  it('resolutionPlanSchema keeps unverified on stored risks', () => {
    const plan = resolutionPlanSchema.parse({
      action: 'fix',
      summary: 's',
      steps: [{ description: 'x' }],
      risks: [riskInput],
      estimatedComplexity: 'low',
    });

    expect(plan.risks?.[0].unverified).toBe(true);
  });
});
