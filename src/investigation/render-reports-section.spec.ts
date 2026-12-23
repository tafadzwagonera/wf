import { MAX_REPORT_SUMMARY_CHARS } from './investigation.defaults';
import type { Claim, InvestigationReport } from './investigation.types';
import { REPORT_CONTRACT_LINE, renderReportsSection } from './render-reports-section';

const claims: Claim[] = [{ id: 'C1', kind: 'risk', statement: 'it breaks', files: ['a.ts'], steps: [0] }];

const createReport = (overrides: Partial<InvestigationReport> = {}): InvestigationReport => ({
  id: 'R1',
  claimId: 'C1',
  verdict: 'confirmed',
  summary: 'because',
  evidence: [{ file: 'a.ts', line: 3, quote: 'quote' }],
  ...overrides,
});

const contractLine
  = "Cite each finding's evidence as [R<n>] in note (only reports that are not refuted), or give a verifiable "
    + 'file, line and exact quote. The evidence rules stated elsewhere in this prompt apply in full.';

describe('renderReportsSection', () => {
  it('uses the exact contract line', () => {
    expect(REPORT_CONTRACT_LINE).toBe(contractLine);
  });

  it('renders one line per report followed by its summary, then the contract line', () => {
    const reports = [createReport(), createReport({ id: 'R2', verdict: 'refuted', summary: 'nope', evidence: [] })];
    expect(renderReportsSection({ reports, claims })).toBe(
      [
        '[R1] confirmed | claim: it breaks | a.ts:3 "quote"',
        'because',
        '[R2] refuted | claim: it breaks',
        'nope',
        contractLine,
      ].join('\n'),
    );
  });

  it('shows the fixed investigator id when the claim is not an identified claim', () => {
    const output = renderReportsSection({ reports: [createReport({ claimId: 'callers' })], claims });
    expect(output.split('\n')[0]).toBe('[R1] confirmed | fixed: callers | a.ts:3 "quote"');
  });

  it('shows the earlier-rounds fixed investigator id', () => {
    const output = renderReportsSection({ reports: [createReport({ claimId: 'earlier-rounds' })], claims });
    expect(output.split('\n')[0]).toContain('fixed: earlier-rounds');
  });

  it('cuts a long summary to MAX_REPORT_SUMMARY_CHARS', () => {
    const summary = 'x'.repeat(MAX_REPORT_SUMMARY_CHARS + 50);
    const output = renderReportsSection({ reports: [createReport({ summary })], claims });
    expect(output.split('\n')[1]).toBe('x'.repeat(MAX_REPORT_SUMMARY_CHARS));
  });

  it('yields only the contract line for no reports', () => {
    expect(renderReportsSection({ reports: [], claims })).toBe(contractLine);
  });

  it('returns identical text for identical input', () => {
    const input = { reports: [createReport()], claims };
    expect(renderReportsSection(input)).toBe(renderReportsSection(input));
  });
});
