import { z } from 'zod';
import { ValidationError } from '../common/utils/errors';
import { formatFieldNames } from '../common/utils/zod-error.util';
import { Autopilot, AutopilotConfigInput, autopilotConfigSchema } from '../common/types/autopilot.schema';

export interface ResolveAutopilotOptions {
  flag: boolean;
  config?: AutopilotConfigInput;
}

const getAutopilotFieldNames = (issues: z.core.$ZodIssue[]): string[] => issues.flatMap(issue =>
  issue.code === 'unrecognized_keys'
    ? issue.keys.map(key => ['autopilot', ...issue.path, key].join('.'))
    : [['autopilot', ...issue.path].join('.')]
);

export const resolveAutopilot = ({ flag, config }: ResolveAutopilotOptions): Autopilot => {
  if (!flag) return { enabled: false };
  const result = autopilotConfigSchema.safeParse(config ?? {});
  if (!result.success) {
    const fieldNames = getAutopilotFieldNames(result.error.issues);
    throw new ValidationError(
      `Invalid wf config: validation failed for: ${formatFieldNames(fieldNames)}`,
      result.error
    );
  }
  return { enabled: true, config: result.data };
};
