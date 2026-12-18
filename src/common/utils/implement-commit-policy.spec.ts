import { resolveCommitPolicy, formatCommitPolicyPromptSection } from './implement-commit-policy';

describe('resolveCommitPolicy', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('allows commits for low complexity', () => {
    expect(resolveCommitPolicy('low')).toEqual({ allowsCommit: true, complexity: 'low' });
  });

  it('allows commits for medium complexity', () => {
    expect(resolveCommitPolicy('medium')).toEqual({ allowsCommit: true, complexity: 'medium' });
  });

  it('blocks commits for high complexity', () => {
    expect(resolveCommitPolicy('high')).toEqual({ allowsCommit: false, complexity: 'high' });
  });

  it('fails closed to high when complexity is undefined', () => {
    expect(resolveCommitPolicy(undefined)).toEqual({ allowsCommit: false, complexity: 'high' });
  });

  it('fails closed to high for an unrecognized complexity value', () => {
    expect(resolveCommitPolicy('trivial')).toEqual({ allowsCommit: false, complexity: 'high' });
  });
});

describe('formatCommitPolicyPromptSection', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('prohibits commits and names the complexity when commits are not allowed', () => {
    const text = formatCommitPolicyPromptSection(resolveCommitPolicy('high'));
    expect(text).toContain('Do not create git commits');
    expect(text).toContain('git commit');
    expect(text).toContain('high');
  });

  it('does not prohibit commits when commits are allowed', () => {
    const text = formatCommitPolicyPromptSection(resolveCommitPolicy('low'));
    expect(text).not.toContain('Do not create git commits');
  });

  it('embeds the ticket key in the commit example when provided', () => {
    const text = formatCommitPolicyPromptSection(resolveCommitPolicy('low'), 'PROJ-42');
    expect(text).toContain('PROJ-42');
    expect(text).toContain('git add');
    expect(text).toContain('git commit -m');
    expect(text).not.toContain('wf issue:commit');
    expect(text).toContain('uppercase letter');
  });

  it('uses a generic placeholder when no ticket key is provided', () => {
    const text = formatCommitPolicyPromptSection(resolveCommitPolicy('low'));
    expect(text).toContain('<ticket-key>');
    expect(text).toContain('git add');
    expect(text).toContain('git commit -m');
    expect(text).not.toContain('wf issue:commit');
    expect(text).toContain('uppercase letter');
  });

  it('includes the override clause in both the permissive and prohibitive text', () => {
    const prohibitive = formatCommitPolicyPromptSection(resolveCommitPolicy('high'));
    const permissive = formatCommitPolicyPromptSection(resolveCommitPolicy('low'));
    expect(prohibitive).toContain('overrides any');
    expect(permissive).toContain('overrides any');
  });

  it('instructs agent not to use --no-verify in the allows-commit branch', () => {
    const text = formatCommitPolicyPromptSection(resolveCommitPolicy('low'));
    expect(text).toContain('--no-verify');
    expect(text).toContain('hooks must run');
  });

  it('instructs agent to leave trailers such as Co-Authored-By out of the commit message', () => {
    const text = formatCommitPolicyPromptSection(resolveCommitPolicy('low'), 'PROJ-42');
    expect(text).toContain('git wrapper rejects');
    expect(text).toContain('no trailers');
    expect(text).toContain('Co-Authored-By');
    expect(text).toContain('Refs: ABC-1');
    expect(text).toContain('ticket references');
  });

  it('does not mention trailers when commits are not allowed', () => {
    const text = formatCommitPolicyPromptSection(resolveCommitPolicy('high'));
    expect(text).not.toContain('trailers');
  });

  it('instructs agent not to use --no-verify in the prohibit-commit branch', () => {
    const text = formatCommitPolicyPromptSection(resolveCommitPolicy('high'));
    expect(text).toContain('--no-verify');
    expect(text).toContain('hooks must run');
  });
});
