import { formatApprovalVerdict } from './approval-verdict';

describe('formatApprovalVerdict', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const blockingIssue = { severity: 'warning' as const, message: 'Bug', file: 'src/a.ts', line: 1, risk: 0.5 };

  it('returns the approved verdict when approved', () => {
    expect(formatApprovalVerdict({ approved: true, modelApproved: true, issues: [] })).toBe('Approved');
  });

  it('explains a model veto with its reason', () => {
    expect(formatApprovalVerdict({ approved: false, modelApproved: false, issues: [], approvalReason: 'Missing tests' }))
      .toBe('Changes requested: model veto — Missing tests');
  });

  it('reads bare model veto when the reason is missing', () => {
    expect(formatApprovalVerdict({ approved: false, modelApproved: false, issues: [] }))
      .toBe('Changes requested: model veto');
  });

  it('counts blocking issues when the model approved', () => {
    expect(formatApprovalVerdict({ approved: false, modelApproved: true, issues: [blockingIssue, blockingIssue] }))
      .toBe('Changes requested: 2 blocking issue(s)');
  });

  it('joins the veto and the blocking count', () => {
    expect(formatApprovalVerdict({
      approved: false, modelApproved: false, issues: [blockingIssue], approvalReason: 'Unclear',
    })).toBe('Changes requested: model veto — Unclear; 1 blocking issue(s)');
  });

  it('stays bare for a legacy review without modelApproved', () => {
    expect(formatApprovalVerdict({ approved: false, issues: [] })).toBe('Changes requested');
  });

  it('does not throw when the review has no issues key', () => {
    expect(formatApprovalVerdict({ approved: false })).toBe('Changes requested');
  });
});
