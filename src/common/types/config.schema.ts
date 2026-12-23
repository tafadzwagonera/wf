import { z } from 'zod';
import { autopilotConfigSchema } from '../../autopilot/autopilot.types';

/**
 * Predicate for Zod refines on regex-valued config fields: true when `pattern`
 * compiles as a regular expression.
 *
 * @param pattern - Candidate regex source
 * @returns True when the pattern compiles
 */
export const isValidRegexPattern = (pattern: string): boolean => {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
};

export const wfAiProviderNameSchema = z.enum(['anthropic', 'openai', 'google', 'deepseek']);

export const wfBackendModeSchema = z.enum(['agent', 'cli', 'standard']);

export const wfPlanSkillNameSchema = z.enum([
  'ecs',
  'express',
  'nestjs',
  'nuxt',
  'react',
  'serverless',
  'test-driven-development',
  'typeorm',
  'typescript',
  'ux',
  'writing-plans',
]);

export const wfImplementSkillNameSchema = z.enum([
  'coding-style',
  'ecs',
  'express',
  'nestjs',
  'nuxt',
  'react',
  'serverless',
  'test-driven-development',
  'typeorm',
  'typescript',
  'ux',
]);

export const wfAiProviderConfigSchema = z.object({
  provider: wfAiProviderNameSchema,
  apiKey: z.string().optional(),
  model: z.string().optional(),
  maxTokens: z.number().int().min(1).optional(),
  backend: wfBackendModeSchema.optional(),
  default: z.boolean().optional(),
});

export const wfDelegationModeSchema = z.enum(['model', 'code']);

export const wfInvestigationConfigSchema = z.object({
  concurrency: z.number().int().min(1).optional(),
}).strict();

export const wfAiStageTargetConfigSchema = z.object({
  provider: wfAiProviderNameSchema,
  model: z.string().min(1).optional(),
  backend: wfBackendModeSchema.optional(),
  maxTokens: z.number().int().min(1).optional(),
  outputFormat: z.enum(['json', 'md', 'yaml', 'yml']).optional(),
  wallClockMs: z.number().int().min(0).optional(),
  inactivityMs: z.number().int().min(0).optional(),
}).strict();

export const wfPlanStageConfigSchema = wfAiStageTargetConfigSchema.extend({
  figma: z.boolean().optional(),
  skills: z.array(wfPlanSkillNameSchema).optional(),
  delegation: wfDelegationModeSchema.optional(),
  investigation: wfInvestigationConfigSchema.optional(),
});

export const wfVerificationConditionsConfigSchema = z
  .object({
    policyFile: z.string().min(1).optional(),
    scripts: z.record(z.string().min(1), z.string().min(1)).optional(),
  })
  .refine(data => data.policyFile || (data.scripts && Object.keys(data.scripts).length > 0), {
    message: 'verificationConditions must specify policyFile or scripts',
  });

export const wfImplementStageModelsConfigSchema = z.object({
  default: z.string().min(1).optional(),
  mechanical: z.string().min(1).optional(),
});

export const wfImplementStageModelRoutingThresholdsConfigSchema = z.object({
  maxTargetedWritesForDefault: z.number().int().min(1).optional(),
  maxPlanStepsForDefault: z.number().int().min(1).optional(),
}).strict();

export const wfStepVerificationModeSchema = z.enum(['push', 'pull']);

const requireModelWithProvider = (
  value: { provider?: unknown; model?: unknown },
  ctx: z.RefinementCtx,
): void => {
  if (!value.provider || value.model) return;
  ctx.addIssue({
    code: 'custom',
    message: "'model' is required when 'provider' is set",
    path: ['model'],
  });
};

const requireAtLeastOneApprovalField = (
  value: { provider?: unknown; model?: unknown; backend?: unknown },
  ctx: z.RefinementCtx,
): void => {
  if (value.provider || value.model || value.backend) return;
  ctx.addIssue({
    code: 'custom',
    message: "'approval' must set at least one of 'provider', 'model' or 'backend'",
  });
};

export const wfPlanStepVerificationConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    stallWindow: z.number().int().min(1).optional(),
    concurrency: z.number().int().min(1).optional(),
    mode: wfStepVerificationModeSchema.optional(),
    provider: wfAiProviderNameSchema.optional(),
    model: z.string().min(1).optional(),
    backend: wfBackendModeSchema.optional(),
  })
  .strict()
  .superRefine(requireModelWithProvider);

export const wfReviewApprovalConfigSchema = z
  .object({
    provider: wfAiProviderNameSchema.optional(),
    model: z.string().min(1).optional(),
    backend: wfBackendModeSchema.optional(),
  })
  .strict()
  .superRefine(requireModelWithProvider)
  .superRefine(requireAtLeastOneApprovalField);

type StepVerificationProviderTarget = {
  provider: z.infer<typeof wfAiProviderNameSchema>;
  planStepVerification?: z.infer<typeof wfPlanStepVerificationConfigSchema>;
};

export const validatePullStepVerificationProvider = (
  value: StepVerificationProviderTarget,
  ctx: z.RefinementCtx,
): void => {
  const verification = value.planStepVerification;
  const provider = verification?.provider ?? value.provider;
  if (verification?.mode !== 'pull' || provider === 'anthropic' || provider === 'openai') return;
  ctx.addIssue({
    code: 'custom',
    message: "planStepVerification.mode 'pull' requires an anthropic or openai provider",
    path: verification.provider ? ['planStepVerification', 'provider'] : ['provider'],
  });
};

export const wfDesignConformanceConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    maxScreenshots: z.number().int().positive().optional(),
    stallWindow: z.number().int().min(1).optional(),
    provider: wfAiProviderNameSchema.optional(),
    model: z.string().min(1).optional(),
    backend: wfBackendModeSchema.optional(),
  })
  .strict()
  .superRefine(requireModelWithProvider);

export const wfStyleCheckConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    maxFunctionLines: z.number().int().positive().optional(),
  })
  .strict();

export const wfImplementStageConfigSchema = wfAiStageTargetConfigSchema
  .omit({ outputFormat: true })
  .extend({
    figma: z.boolean().optional(),
    stallThresholdForVerificationFix: z.number().int().min(1).optional(),
    models: wfImplementStageModelsConfigSchema.optional(),
    modelRoutingThresholds: wfImplementStageModelRoutingThresholdsConfigSchema.optional(),
    skills: z.array(wfImplementSkillNameSchema).optional(),
    delegation: wfDelegationModeSchema.optional(),
    investigation: wfInvestigationConfigSchema.optional(),
    verificationConditions: wfVerificationConditionsConfigSchema.optional(),
    planStepVerification: wfPlanStepVerificationConfigSchema.optional(),
    styleCheck: wfStyleCheckConfigSchema.optional(),
    designConformance: wfDesignConformanceConfigSchema.optional(),
  })
  .strict()
  .superRefine(validatePullStepVerificationProvider);

export const wfReviewStageConfigSchema = wfAiStageTargetConfigSchema.extend({
  sonar: z.boolean().optional(),
  delegation: wfDelegationModeSchema.optional(),
  investigation: wfInvestigationConfigSchema.optional(),
  figma: z.boolean().optional(),
  maxDiffLength: z.number().int().min(1).optional(),
  epilogueTimeoutMs: z.number().int().min(0).optional(),
  approval: wfReviewApprovalConfigSchema.optional(),
});

export const wfCreateStageConfigSchema = z.object({
  verificationConditions: wfVerificationConditionsConfigSchema.optional(),
}).strict();

export const logLevelSchema = z.enum(['error', 'warn', 'info', 'debug']);

export const wfConfigSchema = z.object({
  tracker: z.enum(['jira', 'github', 'bitbucket']).optional(),
  ai: z.array(wfAiProviderConfigSchema).optional(),
  atlassian: z
    .object({
      baseUrl: z.url().optional(),
      email: z.email().optional(),
      apiToken: z.string().optional(),
      jira: z
        .object({
          apiToken: z.string().optional(),
          defaultProject: z.string().optional(),
          legacyApiMode: z.boolean().optional(),
          cloudId: z.string().optional(),
        })
        .optional(),
      bitbucket: z
        .object({
          workspace: z.string().optional(),
          apiToken: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  github: z
    .object({
      token: z.string().optional(),
      defaultRepo: z.string().optional(),
      baseUrl: z.url().optional(),
    })
    .optional(),
  git: z
    .object({
      commitFormat: z.enum(['conventional', 'freeform', 'auto']).optional(),
      branchNamePattern: z
        .string()
        .refine(isValidRegexPattern, { message: 'must be a valid regular expression' })
        .optional(),
      branchPrefixMapping: z
        .object({
          feature: z.string().optional(),
          fix: z.string().optional(),
          investigate: z.string().optional(),
        })
        .optional(),
      protectedBranches: z.array(z.string()).optional(),
    })
    .optional(),
  state: z
    .object({
      directory: z.string().optional(),
    })
    .optional(),
  log: z
    .object({
      directory: z.string().optional(),
      level: logLevelSchema.optional(),
    })
    .optional(),
  logging: z
    .object({
      directory: z.string().optional(),
      level: logLevelSchema.optional(),
    })
    .optional(),
  slack: z
    .object({
      botToken: z.string().optional(),
      userToken: z.string().optional(),
    })
    .optional(),
  figma: z
    .object({
      token: z.string().optional(),
    })
    .optional(),
  stages: z
    .object({
      plan: wfPlanStageConfigSchema.optional(),
      implement: wfImplementStageConfigSchema.optional(),
      create: wfCreateStageConfigSchema.optional(),
      review: wfReviewStageConfigSchema.optional(),
      generate: wfAiStageTargetConfigSchema.optional(),
      fetch: z.string().optional(),
      commit: wfAiStageTargetConfigSchema.optional(),
    })
    .optional(),
  autopilot: autopilotConfigSchema.optional(),
}).strict();

export const normalizedAiProviderConfigSchema = wfAiProviderConfigSchema.extend({
  default: z.boolean(),
  model: z.string(),
});

export const normalizedAiStageTargetConfigSchema = z.object({
  provider: wfAiProviderNameSchema,
  model: z.string(),
  backend: wfBackendModeSchema,
  maxTokens: z.number().int().min(1).optional(),
  outputFormat: z.enum(['json', 'md', 'yaml', 'yml']).optional(),
  wallClockMs: z.number().int().min(0).optional(),
  inactivityMs: z.number().int().min(0).optional(),
});

export const normalizedPlanStageConfigSchema = normalizedAiStageTargetConfigSchema.extend({
  figma: z.boolean().optional(),
  skills: z.array(z.string()).optional(),
  delegation: wfDelegationModeSchema.optional(),
  investigation: wfInvestigationConfigSchema.optional(),
});

export const normalizedReviewStageConfigSchema = normalizedAiStageTargetConfigSchema.extend({
  sonar: z.boolean().optional(),
  delegation: wfDelegationModeSchema.optional(),
  investigation: wfInvestigationConfigSchema.optional(),
  figma: z.boolean().optional(),
  maxDiffLength: z.number().int().min(1).optional(),
  epilogueTimeoutMs: z.number().int().min(0).optional(),
  approval: wfReviewApprovalConfigSchema.optional(),
});

export const normalizedVerificationConditionsConfigSchema = z.object({
  policyFile: z.string().optional(),
  scripts: z.record(z.string(), z.string()),
});

export const normalizedImplementStageConfigSchema = z.object({
  provider: wfAiProviderNameSchema,
  figma: z.boolean().optional(),
  stallThresholdForVerificationFix: z.number().int().min(1).optional(),
  model: z.string().optional(),
  models: z.object({ default: z.string().optional(), mechanical: z.string().optional() }).optional(),
  modelRoutingThresholds: wfImplementStageModelRoutingThresholdsConfigSchema.optional(),
  backend: wfBackendModeSchema,
  maxTokens: z.number().int().min(1).optional(),
  wallClockMs: z.number().int().min(0).optional(),
  inactivityMs: z.number().int().min(0).optional(),
  verificationConditions: normalizedVerificationConditionsConfigSchema.optional(),
  skills: z.array(z.string()).optional(),
  delegation: wfDelegationModeSchema.optional(),
  investigation: wfInvestigationConfigSchema.optional(),
  planStepVerification: wfPlanStepVerificationConfigSchema.optional(),
  designConformance: wfDesignConformanceConfigSchema.optional(),
}).superRefine(validatePullStepVerificationProvider);

export const normalizedCreateStageConfigSchema = z.object({
  verificationConditions: normalizedVerificationConditionsConfigSchema.optional(),
});

export type LogLevel = z.infer<typeof logLevelSchema>;
export type NormalizedAiProviderConfig = z.infer<typeof normalizedAiProviderConfigSchema>;
export type NormalizedAiStageTargetConfig = z.infer<typeof normalizedAiStageTargetConfigSchema>;
export type NormalizedCreateStageConfig = z.infer<typeof normalizedCreateStageConfigSchema>;
export type NormalizedImplementStageConfig = z.infer<typeof normalizedImplementStageConfigSchema>;
export type NormalizedPlanStageConfig = z.infer<typeof normalizedPlanStageConfigSchema>;
export type NormalizedVerificationConditionsConfig = z.infer<typeof normalizedVerificationConditionsConfigSchema>;
export type WfAiProviderConfig = z.infer<typeof wfAiProviderConfigSchema>;
export type WfAiProviderName = z.infer<typeof wfAiProviderNameSchema>;
export type WfAiStageTargetConfig = z.infer<typeof wfAiStageTargetConfigSchema>;
export type WfBackendMode = z.infer<typeof wfBackendModeSchema>;
export type WfConfig = z.infer<typeof wfConfigSchema>;
export type WfConfigInput = z.input<typeof wfConfigSchema>;
export type WfCreateStageConfig = z.infer<typeof wfCreateStageConfigSchema>;
export type WfImplementSkillName = z.infer<typeof wfImplementSkillNameSchema>;
export type WfImplementStageConfig = z.infer<typeof wfImplementStageConfigSchema>;
export type WfImplementStageModelRoutingThresholdsConfig = z.infer<
  typeof wfImplementStageModelRoutingThresholdsConfigSchema
>;
export type WfImplementStageModelsConfig = z.infer<typeof wfImplementStageModelsConfigSchema>;
export type WfPlanSkillName = z.infer<typeof wfPlanSkillNameSchema>;
export type WfStyleCheckConfig = z.infer<typeof wfStyleCheckConfigSchema>;
export type WfPlanStepVerificationConfig = z.infer<typeof wfPlanStepVerificationConfigSchema>;
export type WfPlanStageConfig = z.infer<typeof wfPlanStageConfigSchema>;
export type NormalizedReviewStageConfig = z.infer<typeof normalizedReviewStageConfigSchema>;
export type WfReviewApprovalConfig = z.infer<typeof wfReviewApprovalConfigSchema>;
export type WfReviewStageConfig = z.infer<typeof wfReviewStageConfigSchema>;
export type WfStepVerificationMode = z.infer<typeof wfStepVerificationModeSchema>;
export type WfVerificationConditionsConfig = z.infer<typeof wfVerificationConditionsConfigSchema>;
