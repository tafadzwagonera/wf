import { resolveDelegationMode } from '../common/types/investigation.types';
import { DEFAULT_DELEGATION_MODE, MAX_CLAIMS } from './investigation.defaults';
import {
  identifyOutputJsonSchema,
  identifyOutputSchema,
  investigatorReportJsonSchema,
  investigatorReportSchema,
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

  it('derives a JSON schema with a verdict property', () => {
    expect(typeof investigatorReportJsonSchema).toBe('string');
    expect(JSON.parse(investigatorReportJsonSchema as string).properties.verdict).toBeDefined();
  });
});

describe('delegation default', () => {
  it('matches the common resolver fallback', () => {
    expect(resolveDelegationMode(undefined)).toBe(DEFAULT_DELEGATION_MODE);
  });
});
