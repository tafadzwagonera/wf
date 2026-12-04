import { z } from 'zod';
import {
  codeIssueSchema, codeReviewModelOutputSchema, codeReviewSchema, formatIssueFileLocation,
  formatUiEvidenceCitation, reviewTraceStateNodeSchema, issueEntryPointTraceSchema, concreteTriggerSchema,
} from './review.schema';
import { buildSanitisedJsonSchema } from '../../integrations/ai/schema/openai-json-schema';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object';

const collectOriginNodes = (node: unknown): unknown[] => {
  if (!isRecord(node)) return [];
  const ownOrigin = isRecord(node.properties) && node.properties.origin ? [node.properties.origin] : [];
  return [...ownOrigin, ...Object.values(node).flatMap(collectOriginNodes)];
};

const collectDescriptions = (node: unknown): string[] => {
  if (!isRecord(node)) return [];
  const ownDescription = typeof node.description === 'string' ? [node.description] : [];
  return [...ownDescription, ...Object.values(node).flatMap(collectDescriptions)];
};

describe('codeReviewSchema sanitised serialization', () => {
  it('serializes codeReviewSchema with entry-array property names and descriptions', () => {
    const jsonSchema = z.toJSONSchema(codeReviewSchema);
    expect(jsonSchema).toBeDefined();
    const sanitised = buildSanitisedJsonSchema(jsonSchema);
    expect(sanitised).toBeDefined();
    expect(sanitised).toContain('"name"');
    expect(sanitised).toContain('"value"');
    expect(sanitised).toContain('"before"');
    expect(sanitised).toContain('"after"');
    expect(sanitised).toContain('variables observed at this frame');
    expect(sanitised).toContain('values changed since the previous frame');
    expect(sanitised).toContain('frame-aligned tree');
  });

  it('emitted contract preserves z.unknown() entry properties without additionalProperties:false', () => {
    const jsonSchema = z.toJSONSchema(codeReviewSchema);
    const sanitised = buildSanitisedJsonSchema(jsonSchema);
    expect(sanitised).toBeDefined();
    if (sanitised === undefined) {
      throw new Error('sanitised should not be undefined');
    }
    expect(sanitised).toContain('"value"');
    expect(sanitised).toContain('"before"');
    expect(sanitised).toContain('"after"');
    const parsed = JSON.parse(sanitised);
    expect(parsed).toHaveProperty('$defs');
  });

  it('describes risk as the probability a real user of the live system encounters the issue', () => {
    const jsonSchema = z.toJSONSchema(codeReviewSchema);
    const sanitised = buildSanitisedJsonSchema(jsonSchema);
    if (sanitised === undefined) {
      throw new Error('sanitised should not be undefined');
    }
    expect(collectDescriptions(JSON.parse(sanitised))).toContain(
      'probability (0 to 1) that a real user of the live system encounters the issue, '
      + 'given how often the triggering input or state occurs in production, how many users reach it, '
      + 'and whether guards, gating or config make it rare or unreachable',
    );
  });

  it('keeps the origin description telling the model documentation findings carry no risk', () => {
    const jsonSchema = z.toJSONSchema(codeReviewSchema);
    const sanitised = buildSanitisedJsonSchema(jsonSchema);
    if (sanitised === undefined) {
      throw new Error('sanitised should not be undefined');
    }
    const originNodes = collectOriginNodes(JSON.parse(sanitised));
    expect(originNodes.length).toBeGreaterThan(0);
    expect(originNodes.flatMap(collectDescriptions)).toContain(
      'comment, JSDoc, README and Markdown findings must be "documentation" and carry no risk',
    );
  });

  it('emits typed schemas for arbitrary trace values', () => {
    const jsonSchema = buildSanitisedJsonSchema(z.toJSONSchema(codeReviewModelOutputSchema));

    expect(jsonSchema).toBeDefined();
    expect(jsonSchema).not.toContain('"value":{}');
    expect(jsonSchema).not.toContain('"before":{}');
    expect(jsonSchema).not.toContain('"after":{}');
  });
});

describe('codeReviewModelOutputSchema', () => {
  const modelReview = {
    summary: 's',
    issues: [{ severity: 'error', message: 'm', unverified: true }],
    suggestions: [],
    approved: true,
    modelApproved: false,
    traceProvenance: 'unavailable',
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['best-effort', 'evidence-based', null, undefined])(
    'rejects empty traces with provenance %s', traceProvenance => {
      for (const callStack of [[], null, undefined]) {
        const result = codeReviewModelOutputSchema.safeParse({ ...modelReview, traceProvenance, callStack });
        expect(result.success).toBe(false);
        expect(result.error?.issues.map(issue => issue.path)).toContainEqual(['callStack']);
      }
    },
  );

  it('reports both missing trace and veto reason', () => {
    const result = codeReviewModelOutputSchema.safeParse({
      ...modelReview, approved: false, traceProvenance: 'best-effort', callStack: [],
    });
    expect(result.error?.issues.map(issue => issue.path)).toEqual(
      expect.arrayContaining([['callStack'], ['approvalReason']]),
    );
  });

  it('accepts an unavailable empty trace', () => {
    const result = codeReviewModelOutputSchema.parse({ ...modelReview, callStack: [], stateTransition: {} });
    expect(result.traceProvenance).toBe('unavailable');
    expect(result.callStack).toEqual([]);
    expect(result.stateTransition).toEqual({});
  });

  it.each(['best-effort', 'evidence-based'])('rejects a frame without state transition steps with provenance %s',
    traceProvenance => {
      for (const stateTransition of [{}, { steps: [] }, null, undefined]) {
        const result = codeReviewModelOutputSchema.safeParse({
          ...modelReview, traceProvenance, callStack: [{ frame: 'save()' }], stateTransition,
        });
        expect(result.success).toBe(false);
        expect(result.error?.issues.map(issue => issue.path)).toContainEqual(['stateTransition']);
      }
    });

  it.each(['best-effort', 'evidence-based'])('accepts a frame with provenance %s', traceProvenance => {
    const result = codeReviewModelOutputSchema.parse({
      ...modelReview, traceProvenance, callStack: [{ frame: 'save()' }],
      stateTransition: { steps: [{ frame: 'save()' }] },
    });
    expect(result.callStack).toEqual([{ frame: 'save()' }]);
    expect(result.traceProvenance).toBe(traceProvenance);
  });

  it('omits tool-owned fields from the sanitized model contract', () => {
    const schema = buildSanitisedJsonSchema(z.toJSONSchema(codeReviewModelOutputSchema));
    if (schema === undefined) throw new Error('sanitised schema is undefined');
    const properties = JSON.parse(schema).properties;
    expect(properties).not.toHaveProperty('executionMode');
    expect(properties).not.toHaveProperty('repairStrategy');
    expect(properties).toHaveProperty('callStack');
    expect(properties).toHaveProperty('traceProvenance');
  });

  it('drops unverified and modelApproved supplied by the model', () => {
    const parsed = codeReviewModelOutputSchema.parse(modelReview);

    expect(parsed.issues[0]).not.toHaveProperty('unverified');
    expect(parsed).not.toHaveProperty('modelApproved');
  });

  it('keeps unverified and modelApproved out of the response contract sent to the model', () => {
    const contract = JSON.stringify(z.toJSONSchema(codeReviewModelOutputSchema));

    expect(contract).not.toContain('"unverified"');
    expect(contract).not.toContain('"modelApproved"');
  });

  it('asks the model for approvalReason in the response contract', () => {
    expect(JSON.stringify(z.toJSONSchema(codeReviewModelOutputSchema))).toContain('"approvalReason"');
  });

  it.each([
    ['missing', undefined],
    ['null', null],
    ['blank', '   '],
  ])('rejects a veto whose approvalReason is %s at the approvalReason path', (_label, approvalReason) => {
    const result = codeReviewModelOutputSchema.safeParse({ ...modelReview, approved: false, approvalReason });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0].path).toEqual(['approvalReason']);
  });

  it('accepts a veto that carries a reason', () => {
    const parsed = codeReviewModelOutputSchema.parse({
      ...modelReview, approved: false, approvalReason: 'Cannot pin the finding to a line',
    });

    expect(parsed.approvalReason).toBe('Cannot pin the finding to a line');
  });

  it('accepts an approval without a reason', () => {
    expect(codeReviewModelOutputSchema.parse(modelReview).approved).toBe(true);
  });
});

describe('codeReviewSchema approvalReason', () => {
  const storedReview = { summary: 's', issues: [], suggestions: [], approved: false };

  it.each([
    ['absent', undefined],
    ['null', null],
  ])('parses an artifact whose approvalReason is %s', (_label, approvalReason) => {
    expect(codeReviewSchema.parse({ ...storedReview, approvalReason }).approvalReason).toBeUndefined();
  });
});

describe('reviewTraceStateNodeSchema', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('entry array captured field', () => {
    it('parses entry array format unchanged', () => {
      const result = reviewTraceStateNodeSchema.parse({
        frame: 'Service.method()',
        captured: [
          { name: 'config', value: { debug: true } },
          { name: 'logger', value: 'Logger instance' },
        ],
      });

      expect(result.captured).toEqual([
        { name: 'config', value: { debug: true } },
        { name: 'logger', value: 'Logger instance' },
      ]);
    });

    it('converts legacy record input {a: 1} to entry array [{name: "a", value: 1}]', () => {
      const result = reviewTraceStateNodeSchema.parse({
        frame: 'Service.method()',
        captured: { a: 1 },
      });

      expect(result.captured).toEqual([
        { name: 'a', value: 1 },
      ]);
    });
  });

  describe('entry array changes field', () => {
    it('parses entry array format unchanged', () => {
      const result = reviewTraceStateNodeSchema.parse({
        frame: 'Service.method()',
        changes: [
          { name: 'count', before: 0, after: 5 },
          { name: 'status', before: 'idle', after: 'active' },
        ],
      });

      expect(result.changes).toEqual([
        { name: 'count', before: 0, after: 5 },
        { name: 'status', before: 'idle', after: 'active' },
      ]);
    });

    it('converts legacy record input {a: {before: 1, after: 2}} to entry array', () => {
      const result = reviewTraceStateNodeSchema.parse({
        frame: 'Service.method()',
        changes: { a: { before: 1, after: 2 } },
      });

      expect(result.changes).toEqual([
        { name: 'a', before: 1, after: 2 },
      ]);
    });
  });

  describe('combined entry arrays', () => {
    it('parses captured and changes entry arrays unchanged', () => {
      const result = reviewTraceStateNodeSchema.parse({
        frame: 'Service.method()',
        captured: [{ name: 'var1', value: 'value1' }],
        changes: [{ name: 'var2', before: 'old', after: 'new' }],
      });

      expect(result.captured).toEqual([{ name: 'var1', value: 'value1' }]);
      expect(result.changes).toEqual([{ name: 'var2', before: 'old', after: 'new' }]);
    });

    it('converts legacy record input captured: {a: 1} and changes: {a: {before: 1, after: 2}}', () => {
      const result = reviewTraceStateNodeSchema.parse({
        frame: 'Service.method()',
        captured: { a: 1 },
        changes: { a: { before: 1, after: 2 } },
      });

      expect(result.captured).toEqual([{ name: 'a', value: 1 }]);
      expect(result.changes).toEqual([{ name: 'a', before: 1, after: 2 }]);
    });
  });
});

describe('codeIssueSchema', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('accepts all optional fields present', () => {
    it('parses a fully specified issue', () => {
      const result = codeIssueSchema.parse({
        severity: 'error',
        message: 'Something went wrong',
        file: 'src/foo.ts',
        line: 10,
        endLine: 14,
        suggestion: 'Fix it',
      });

      expect(result.severity).toBe('error');
      expect(result.message).toBe('Something went wrong');
      expect(result.file).toBe('src/foo.ts');
      expect(result.line).toBe(10);
      expect(result.endLine).toBe(14);
      expect(result.suggestion).toBe('Fix it');
    });
  });

  describe('accepts optional fields omitted', () => {
    it('leaves optional fields as undefined when absent', () => {
      const result = codeIssueSchema.parse({ severity: 'warning', message: 'Minor issue' });

      expect(result.file).toBeUndefined();
      expect(result.line).toBeUndefined();
      expect(result.suggestion).toBeUndefined();
    });
  });

  describe('coerces null line to undefined', () => {
    it('converts null line to undefined', () => {
      const result = codeIssueSchema.parse({ severity: 'info', message: 'x', line: null });

      expect(result.line).toBeUndefined();
    });
  });

  describe('coerces null file to undefined', () => {
    it('converts null file to undefined', () => {
      const result = codeIssueSchema.parse({ severity: 'info', message: 'x', file: null });

      expect(result.file).toBeUndefined();
    });
  });

  describe('coerces null suggestion to undefined', () => {
    it('converts null suggestion to undefined', () => {
      const result = codeIssueSchema.parse({ severity: 'info', message: 'x', suggestion: null });

      expect(result.suggestion).toBeUndefined();
    });
  });

  describe('accepts endLine range', () => {
    it('parses endLine and returns the value', () => {
      const result = codeIssueSchema.parse({
        severity: 'info',
        message: 'Unused import spans multiple lines.',
        file: 'src/utils.ts',
        line: 10,
        endLine: 14,
      });

      expect(result.endLine).toBe(14);
    });
  });

  describe('coerces null endLine to undefined', () => {
    it('converts null endLine to undefined', () => {
      const result = codeIssueSchema.parse({ severity: 'info', message: 'x', endLine: null });

      expect(result.endLine).toBeUndefined();
    });
  });

  describe('rejects non-numeric line', () => {
    it('throws when line is a string', () => {
      expect(() =>
        codeIssueSchema.parse({ severity: 'error', message: 'x', line: 'not-a-number' })
      ).toThrow();
    });
  });

  describe('origin field', () => {
    it('accepts "comment-policy"', () => {
      const result = codeIssueSchema.parse({ severity: 'warning', message: 'msg', origin: 'comment-policy' });

      expect(result.origin).toBe('comment-policy');
    });

    it('accepts "documentation"', () => {
      const result = codeIssueSchema.parse({ severity: 'warning', message: 'msg', origin: 'documentation' });

      expect(result.origin).toBe('documentation');
    });

    it('treats missing origin as undefined', () => {
      const result = codeIssueSchema.parse({ severity: 'info', message: 'msg' });

      expect(result.origin).toBeUndefined();
    });

    it('treats null origin as undefined via nullableOptional', () => {
      const result = codeIssueSchema.parse({ severity: 'info', message: 'msg', origin: null });

      expect(result.origin).toBeUndefined();
    });

    it('rejects unknown origin values', () => {
      expect(() => codeIssueSchema.parse({ severity: 'info', message: 'msg', origin: 'other' })).toThrow();
    });
  });

  describe('risk field', () => {
    it.each([[0], [0.5], [1]])('accepts risk %s', risk => {
      const result = codeIssueSchema.parse({ severity: 'error', message: 'msg', risk });

      expect(result.risk).toBe(risk);
    });

    it('treats missing risk as undefined', () => {
      const result = codeIssueSchema.parse({ severity: 'error', message: 'msg' });

      expect(result.risk).toBeUndefined();
    });

    it('treats null risk as undefined via nullableOptional', () => {
      const result = codeIssueSchema.parse({ severity: 'error', message: 'msg', risk: null });

      expect(result.risk).toBeUndefined();
    });

    it.each([[-0.1], [1.1]])('rejects out-of-range risk %s', risk => {
      expect(() => codeIssueSchema.parse({ severity: 'error', message: 'msg', risk })).toThrow();
    });
  });

  describe('evidence field', () => {
    it('accepts citations with and without a note', () => {
      const result = codeIssueSchema.parse({
        severity: 'error',
        message: 'msg',
        evidence: [{ file: 'src/a.ts', line: 3, note: 'returns undefined' }, { file: 'src/b.ts', line: 7 }],
      });

      expect(result.evidence).toEqual([
        { file: 'src/a.ts', line: 3, note: 'returns undefined' },
        { file: 'src/b.ts', line: 7 },
      ]);
    });

    it('keeps the quote and treats a null quote as absent', () => {
      const result = codeIssueSchema.parse({
        severity: 'error',
        message: 'msg',
        evidence: [{ file: 'src/a.ts', line: 3, quote: 'const a = 1;' }, { file: 'src/b.ts', line: 7, quote: null }],
      });

      expect(result.evidence?.[0].quote).toBe('const a = 1;');
      expect(result.evidence?.[1].quote).toBeUndefined();
    });

    it('keeps the issue quote and treats a null quote as absent', () => {
      expect(codeIssueSchema.parse({ severity: 'info', message: 'm', quote: 'const a = 1;' }).quote).toBe('const a = 1;');
      expect(codeIssueSchema.parse({ severity: 'info', message: 'm', quote: null }).quote).toBeUndefined();
    });

    it('treats null evidence as undefined', () => {
      const result = codeIssueSchema.parse({ severity: 'error', message: 'msg', evidence: null });

      expect(result.evidence).toBeUndefined();
    });

    it.each([[0], [-3], [12.5]])('rejects non-positive-integer line %s', line => {
      expect(() =>
        codeIssueSchema.parse({ severity: 'error', message: 'msg', evidence: [{ file: 'src/a.ts', line }] })
      ).toThrow();
    });

    it('rejects a citation missing line', () => {
      expect(() =>
        codeIssueSchema.parse({ severity: 'error', message: 'msg', evidence: [{ file: 'src/a.ts' }] })
      ).toThrow();
    });
  });

  describe('review repair metadata', () => {
    it('accepts repairStrategy "validation" on a review payload', () => {
      const result = codeReviewSchema.safeParse({
        summary: 'ok',
        issues: [],
        suggestions: [],
        approved: true,
        repairStrategy: 'validation',
      });

      expect(result.success).toBe(true);
    });
  });

  describe('coerces nullable strict-output fields', () => {
    it('accepts null for optional review metadata', () => {
      const result = codeReviewSchema.parse({
        summary: 'ok',
        issues: [],
        executionMode: null,
        callStack: [{ frame: 'reviewCode', children: null }],
        stateTransition: null,
        suggestions: [],
        approved: true,
      });

      expect(result.executionMode).toBeUndefined();
      expect(result.callStack?.[0].children).toBeUndefined();
      expect(result.stateTransition).toBeUndefined();
    });
  });
});

describe('formatIssueFileLocation', () => {
  it.each([
    [{}, ''],
    [{ line: 4 }, ''],
    [{ file: 'a.ts' }, 'a.ts'],
    [{ file: 'a.ts', endLine: 9 }, 'a.ts'],
    [{ file: 'a.ts', line: 4 }, 'a.ts:4'],
    [{ file: 'a.ts', line: 4, endLine: 4 }, 'a.ts:4'],
    [{ file: 'a.ts', line: 4, endLine: 2 }, 'a.ts:4'],
    [{ file: 'a.ts', line: 4, endLine: 9 }, 'a.ts:4-9'],
  ])('formats %j as %j', (issue, expected) => {
    expect(formatIssueFileLocation(issue)).toBe(expected);
  });
});

describe('codeIssueSchema uiEvidence', () => {
  afterEach(() => jest.restoreAllMocks());

  it('parses uiEvidence citations and formats them with scenario, file and note', () => {
    const issue = codeIssueSchema.parse({
      severity: 'warning',
      message: 'Title is missing',
      uiEvidence: [{ scenario: 'title', file: 'screenshot-1.png', note: 'no heading rendered' }, { scenario: 'cart', file: 'snapshot-final.txt' }],
    });
    expect(issue.uiEvidence).toHaveLength(2);
    expect(issue.uiEvidence?.map(formatUiEvidenceCitation)).toEqual([
      'title/screenshot-1.png — no heading rendered',
      'cart/snapshot-final.txt',
    ]);
  });

  it('treats null uiEvidence as absent', () => {
    expect(codeIssueSchema.parse({ severity: 'info', message: 'm', uiEvidence: null }).uiEvidence).toBeUndefined();
  });

  it('keeps uiEvidence in the model output schema', () => {
    const parsed = codeReviewModelOutputSchema.parse({
      summary: 's', approved: true, suggestions: [], traceProvenance: 'unavailable',
      issues: [{ severity: 'info', message: 'm', uiEvidence: [{ scenario: 'a', file: 'b.png' }] }],
    });
    expect(parsed.issues[0].uiEvidence).toEqual([{ scenario: 'a', file: 'b.png' }]);
  });
});

describe('issueEntryPointTraceSchema', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('parses entryPoint string and steps array with citations', () => {
    const result = issueEntryPointTraceSchema.parse({
      entryPoint: 'POST /api/users',
      steps: [
        { file: 'src/controller.ts', line: 10, quote: 'async handleRequest' },
        { file: 'src/service.ts', line: 25, quote: 'validate(input)' },
      ],
    });

    expect(result.entryPoint).toBe('POST /api/users');
    if (!result.steps) throw new Error('steps should be defined');
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0]).toEqual({ file: 'src/controller.ts', line: 10, quote: 'async handleRequest' });
  });

  it('treats null steps as undefined', () => {
    const result = issueEntryPointTraceSchema.parse({
      entryPoint: 'CLI command',
      steps: null,
    });

    expect(result.entryPoint).toBe('CLI command');
    expect(result.steps).toBeUndefined();
  });
});

describe('concreteTriggerSchema', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('parses input, expectedOutput and actualOutput as strings', () => {
    const result = concreteTriggerSchema.parse({
      input: '{ "name": "" }',
      expectedOutput: 'User created',
      actualOutput: 'Error: name is required',
    });

    expect(result.input).toBe('{ "name": "" }');
    expect(result.expectedOutput).toBe('User created');
    expect(result.actualOutput).toBe('Error: name is required');
  });

  it('tells the model that triggerPath citations are required for an error to keep its tier', () => {
    const triggerPathDescription = concreteTriggerSchema.shape.triggerPath.description;
    const triggerDescription = codeIssueSchema.shape.concreteTrigger.description;

    expect(triggerPathDescription).toContain('required for an error to keep its severity');
    expect(triggerDescription).toContain('required for an error to keep its severity');
  });

  it('accepts optional triggerPath with citations', () => {
    const result = concreteTriggerSchema.parse({
      input: 'invalid data',
      expectedOutput: 'validation success',
      actualOutput: 'validation error',
      triggerPath: [
        { file: 'src/validate.ts', line: 5, quote: 'isValid()' },
      ],
    });

    expect(result.triggerPath).toHaveLength(1);
    expect(result.triggerPath?.[0]).toEqual({ file: 'src/validate.ts', line: 5, quote: 'isValid()' });
  });

  it('treats null triggerPath as undefined', () => {
    const result = concreteTriggerSchema.parse({
      input: 'test',
      expectedOutput: 'ok',
      actualOutput: 'error',
      triggerPath: null,
    });

    expect(result.triggerPath).toBeUndefined();
  });
});

describe('codeIssueSchema with evidence demotion fields', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('accepts entryPointTrace on a warning issue', () => {
    const result = codeIssueSchema.parse({
      severity: 'warning',
      message: 'msg',
      entryPointTrace: {
        entryPoint: 'POST /api/x',
        steps: [{ file: 'src/a.ts', line: 1, quote: 'x' }],
      },
    });

    expect(result.entryPointTrace).toBeDefined();
    expect(result.entryPointTrace?.entryPoint).toBe('POST /api/x');
  });

  it('accepts concreteTrigger on an error issue', () => {
    const result = codeIssueSchema.parse({
      severity: 'error',
      message: 'msg',
      concreteTrigger: {
        input: 'x',
        expectedOutput: 'y',
        actualOutput: 'z',
      },
    });

    expect(result.concreteTrigger).toBeDefined();
    expect(result.concreteTrigger?.input).toBe('x');
  });

  it('accepts evidenceDemotion as a severity set by wf', () => {
    const result = codeIssueSchema.parse({
      severity: 'error',
      message: 'msg',
      evidenceDemotion: 'warning',
    });

    expect(result.evidenceDemotion).toBe('warning');
  });

  it('treats null entryPointTrace as undefined', () => {
    const result = codeIssueSchema.parse({
      severity: 'warning',
      message: 'msg',
      entryPointTrace: null,
    });

    expect(result.entryPointTrace).toBeUndefined();
  });

  it('treats null evidenceDemotion as undefined', () => {
    const result = codeIssueSchema.parse({
      severity: 'error',
      message: 'msg',
      evidenceDemotion: null,
    });

    expect(result.evidenceDemotion).toBeUndefined();
  });
});

describe('codeIssueModelOutputSchema with evidence demotion', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('drops evidenceDemotion supplied by post-processing while keeping entryPointTrace and concreteTrigger', () => {
    const parsed = codeReviewModelOutputSchema.parse({
      summary: 's',
      traceProvenance: 'unavailable',
      issues: [{
        severity: 'error',
        message: 'm',
        entryPointTrace: { entryPoint: 'x', steps: [] },
        concreteTrigger: { input: 'a', expectedOutput: 'b', actualOutput: 'c' },
        evidenceDemotion: 'warning',
      }],
      suggestions: [],
      approved: true,
    });

    expect(parsed.issues[0].entryPointTrace).toBeDefined();
    expect(parsed.issues[0].concreteTrigger).toBeDefined();
    expect(parsed.issues[0]).not.toHaveProperty('evidenceDemotion');
  });

  it('keeps evidenceDemotion out of the response contract sent to the model', () => {
    const contract = JSON.stringify(z.toJSONSchema(codeReviewModelOutputSchema));

    expect(contract).not.toContain('"evidenceDemotion"');
  });
});
