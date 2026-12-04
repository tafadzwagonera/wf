import { ValidationError } from '../../common/utils/errors';

export type JiraApiMode = 'legacy' | 'scoped';

let override: JiraApiMode | undefined;

export const parseJiraApiMode = (value: string): JiraApiMode => {
  if (value === 'legacy' || value === 'scoped') return value;
  throw new ValidationError(`Invalid Jira API mode: ${value}. Use legacy or scoped.`);
};

export const setJiraApiModeOverride = (value?: JiraApiMode): void => {
  override = value;
};

export const getJiraApiModeOverride = (): JiraApiMode | undefined => override;

export const resetJiraApiModeOverride = (): void => {
  override = undefined;
};
