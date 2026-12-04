import { ValidationError } from '../../common/utils/errors';
import { getJiraApiModeOverride, parseJiraApiMode, resetJiraApiModeOverride, setJiraApiModeOverride } from './jira-api-mode-override';

describe('Jira API mode override', () => {
  afterEach(() => {
    resetJiraApiModeOverride();
    jest.restoreAllMocks();
  });

  it.each(['legacy', 'scoped'] as const)('accepts %s', mode => {
    expect(parseJiraApiMode(mode)).toBe(mode);
    setJiraApiModeOverride(mode);
    expect(getJiraApiModeOverride()).toBe(mode);
    resetJiraApiModeOverride();
    expect(getJiraApiModeOverride()).toBeUndefined();
  });

  it('rejects other modes', () => {
    expect(() => parseJiraApiMode('invalid')).toThrow(ValidationError);
  });
});
