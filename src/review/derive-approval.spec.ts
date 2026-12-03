import type { CodeReview } from '../common/types/review.schema';
import { deriveApproval, formatApprovalVerdict } from './derive-approval';

describe('deriveApproval', () => {
  describe('with error severity issues', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns false when an error severity issue exists, even if model approved is true', () => {
      const issues = [
        { severity: 'error' as const, message: 'Critical issue', file: 'src/test.ts', line: 1 },
      ];
      const result = deriveApproval(issues, true);
      expect(result).toBe(false);
    });

    it('returns false when a mixed list contains an error', () => {
      const issues = [
        { severity: 'warning' as const, message: 'Minor', file: 'src/test.ts', line: 1 },
        { severity: 'error' as const, message: 'Critical', file: 'src/test.ts', line: 2 },
        { severity: 'info' as const, message: 'FYI', file: 'src/test.ts', line: 3 },
      ];
      const result = deriveApproval(issues, true);
      expect(result).toBe(false);
    });
  });

  describe('with non-error severity issues', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns false when a warning without risk exists and model approved is true', () => {
      const issues = [
        { severity: 'warning' as const, message: 'Minor issue', file: 'src/test.ts', line: 1 },
      ];
      const result = deriveApproval(issues, true);
      expect(result).toBe(false);
    });

    it('returns true when an info exists and model approved is true', () => {
      const issues = [
        { severity: 'info' as const, message: 'FYI', file: 'src/test.ts', line: 1 },
      ];
      const result = deriveApproval(issues, true);
      expect(result).toBe(true);
    });
  });

  describe('risk-adjusted severity', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns false when an error issue carries a risk of 0.5', () => {
      const issues = [
        { severity: 'error' as const, message: 'Unlikely issue', file: 'src/test.ts', line: 1, risk: 0.5 },
      ];
      const result = deriveApproval(issues, true);
      expect(result).toBe(false);
    });

    it('returns false when an error issue carries a risk that keeps it at error', () => {
      const issues = [
        { severity: 'error' as const, message: 'Likely issue', file: 'src/test.ts', line: 1, risk: 0.9 },
      ];
      const result = deriveApproval(issues, true);
      expect(result).toBe(false);
    });

    it('returns false when an error issue carries no risk', () => {
      const issues = [
        { severity: 'error' as const, message: 'Critical issue', file: 'src/test.ts', line: 1 },
      ];
      const result = deriveApproval(issues, true);
      expect(result).toBe(false);
    });

    it('returns false when only warnings remain even at full risk', () => {
      const issues = [
        { severity: 'warning' as const, message: 'Minor issue', file: 'src/test.ts', line: 1, risk: 1 },
      ];
      const result = deriveApproval(issues, true);
      expect(result).toBe(false);
    });

    it('returns true when a warning carries a risk below the gate', () => {
      const issues = [
        { severity: 'warning' as const, message: 'Minor issue', file: 'src/test.ts', line: 1, risk: 0.1 },
      ];
      expect(deriveApproval(issues, true)).toBe(true);
    });

    it('returns false for an unverified warning at risk 0.5', () => {
      const issues = [
        { severity: 'warning' as const, message: 'Unproven', file: 'src/test.ts', line: 1, risk: 0.5, unverified: true },
      ];
      expect(deriveApproval(issues, true)).toBe(false);
    });
  });

  describe('documentation-origin issues', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns true when a documentation-origin issue is error severity with no risk', () => {
      const issues = [
        {
          severity: 'error' as const, message: 'Comment restates the code', file: 'src/test.ts', line: 1,
          origin: 'documentation' as const,
        },
      ];
      const result = deriveApproval(issues, true);
      expect(result).toBe(true);
    });

    it('returns true when a comment-policy-origin issue is error severity', () => {
      const issues = [
        {
          severity: 'error' as const, message: '[comment-policy] Newly added comment requires human approval.',
          file: 'src/test.ts', line: 1, origin: 'comment-policy' as const,
        },
      ];
      const result = deriveApproval(issues, true);
      expect(result).toBe(true);
    });

    it('returns true when an untagged error issue targets a Markdown file', () => {
      const issues = [
        { severity: 'error' as const, message: 'Stale README', file: 'README.md', line: 1, risk: 0.9 },
      ];
      expect(deriveApproval(issues, true)).toBe(true);
    });

    it('returns false when an untagged error issue targets a code file', () => {
      const issues = [
        { severity: 'error' as const, message: 'Bug', file: 'src/test.ts', line: 1, risk: 0.9 },
      ];
      expect(deriveApproval(issues, true)).toBe(false);
    });

    it('returns true when a documentation-origin error issue carries risk', () => {
      const issues = [
        {
          severity: 'error' as const, message: 'Comment restates the code', file: 'src/test.ts', line: 1,
          origin: 'documentation' as const, risk: 0.9,
        },
      ];
      expect(deriveApproval(issues, true)).toBe(true);
    });

    it('still blocks on an unrelated error issue alongside an error-severity documentation issue', () => {
      const issues = [
        {
          severity: 'error' as const, message: 'Comment restates the code', file: 'src/test.ts', line: 1,
          origin: 'documentation' as const,
        },
        { severity: 'error' as const, message: 'Critical issue', file: 'src/test.ts', line: 2 },
      ];
      const result = deriveApproval(issues, true);
      expect(result).toBe(false);
    });
  });

  describe('evidence demotion', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns true when an error is demoted to info and falls below the gate', () => {
      const issues = [
        { severity: 'error' as const, message: 'Critical issue', file: 'src/test.ts', line: 1, evidenceDemotion: 'info' as const },
      ];
      const result = deriveApproval(issues, true);
      expect(result).toBe(true);
    });

    it('returns false when an error is demoted to warning and still blocks', () => {
      const issues = [
        { severity: 'error' as const, message: 'Issue', file: 'src/test.ts', line: 1, risk: 0.5, evidenceDemotion: 'warning' as const },
      ];
      const result = deriveApproval(issues, true);
      expect(result).toBe(false);
    });
  });

  describe('model approval value handling', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns the model value when issues are empty', () => {
      const issues: CodeReview['issues'] = [];
      expect(deriveApproval(issues, true)).toBe(true);
      expect(deriveApproval(issues, false)).toBe(false);
    });

    it('returns false when model approved is false, regardless of warnings', () => {
      const issues = [
        { severity: 'warning' as const, message: 'Minor issue', file: 'src/test.ts', line: 1 },
      ];
      const result = deriveApproval(issues, false);
      expect(result).toBe(false);
    });
  });
});

describe('formatApprovalVerdict', () => {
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
