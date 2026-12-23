import { resolveDelegationMode } from '../common/types/investigation.types';
import { DEFAULT_DELEGATION_MODE, MAX_CLAIMS } from './investigation.defaults';
import {
  claimSchema,
  identifyOutputJsonSchema,
  identifyOutputSchema,
  identifyReplySchema,
  identifyStructuredSchema,
  investigatorReplyJsonSchema,
  investigatorReplySchema,
  investigatorReportSchema,
  toStructuredSchema,
} from './investigation.schema';

const claim = { id: 'C1', kind: 'risk', statement: 's', files: ['a.ts'], steps: [0] };
const report = {
  id: 'R1',
  claimId: 'C1',
  verdict: 'confirmed',
  summary: 's',
  evidence: [{ file: 'a.ts', line: 3, quote: 'x' }],
};

describe('identify output schema', () => {
  it('accepts a valid claim list', () => {
    expect(identifyOutputSchema.safeParse({ claims: [claim] }).success).toBe(true);
  });

  it.each([
    ['an unknown kind', { claims: [{ ...claim, kind: 'other' }] }],
    ['a missing statement', { claims: [{ id: 'C1', kind: 'risk', files: [], steps: [] }] }],
    ['more than MAX_CLAIMS claims', { claims: Array.from({ length: MAX_CLAIMS + 1 }, () => claim) }],
  ])('rejects %s', (_label, input) => {
    expect(identifyOutputSchema.safeParse(input).success).toBe(false);
  });

  it('derives a JSON schema with a claims property', () => {
    expect(typeof identifyOutputJsonSchema).toBe('string');
    expect(JSON.parse(identifyOutputJsonSchema as string).properties.claims).toBeDefined();
  });
});

describe('claim schema', () => {
  it.each(['risk', 'issue', 'assumption', 'file', 'callsite', 'reuse'])('accepts kind %s', kind => {
    expect(claimSchema.parse({ ...claim, kind }).kind).toBe(kind);
  });

  it('rejects kind behavior', () => {
    expect(claimSchema.safeParse({ ...claim, kind: 'behavior' }).success).toBe(false);
  });
});

describe('identify reply schema', () => {
  it('parses more than MAX_CLAIMS claims so the service can cap them', () => {
    const result = identifyReplySchema.parse({ claims: Array.from({ length: 13 }, () => claim) });
    expect(result.claims).toHaveLength(13);
  });

  it('rejects an unknown kind', () => {
    expect(identifyReplySchema.safeParse({ claims: [{ ...claim, kind: 'other' }] }).success).toBe(false);
  });
});

describe('investigator report schema', () => {
  it('accepts a valid report', () => {
    expect(investigatorReportSchema.safeParse(report).success).toBe(true);
  });

  it.each([
    ['verdict maybe', { ...report, verdict: 'maybe' }],
    ['line 0', { ...report, evidence: [{ file: 'a.ts', line: 0, quote: 'x' }] }],
    ['line 1.5', { ...report, evidence: [{ file: 'a.ts', line: 1.5, quote: 'x' }] }],
  ])('rejects %s', (_label, input) => {
    expect(investigatorReportSchema.safeParse(input).success).toBe(false);
  });

  it('requires claimId', () => {
    const { claimId: _claimId, ...withoutClaimId } = report;
    expect(investigatorReportSchema.safeParse(withoutClaimId).success).toBe(false);
  });
});

describe('investigator reply schema', () => {
  const reply = { verdict: 'confirmed', summary: 's', evidence: [] };

  it('parses a reply without id or claimId', () => {
    expect(investigatorReplySchema.parse(reply)).toEqual(reply);
  });

  it('rejects verdict maybe', () => {
    expect(investigatorReplySchema.safeParse({ ...reply, verdict: 'maybe' }).success).toBe(false);
  });

  it('derives a JSON schema with verdict, summary and evidence but no id or claimId', () => {
    expect(typeof investigatorReplyJsonSchema).toBe('string');
    const { properties } = JSON.parse(investigatorReplyJsonSchema as string);
    expect(properties.verdict).toBeDefined();
    expect(properties.summary).toBeDefined();
    expect(properties.evidence).toBeDefined();
    expect(properties.id).toBeUndefined();
    expect(properties.claimId).toBeUndefined();
  });
});

describe('toStructuredSchema', () => {
  it('throws naming the schema when the JSON schema is undefined', () => {
    expect(() => toStructuredSchema('investigation_report', undefined)).toThrow('investigation_report');
  });

  it('parses a JSON schema string', () => {
    expect(toStructuredSchema('x', '{"a":1}')).toEqual({ a: 1 });
  });

  it('exports the identify structured schema built from the identify JSON schema', () => {
    expect(identifyStructuredSchema).toEqual(JSON.parse(identifyOutputJsonSchema as string));
  });
});

describe('delegation default', () => {
  it('matches the common resolver fallback', () => {
    expect(resolveDelegationMode(undefined)).toBe(DEFAULT_DELEGATION_MODE);
  });
});
