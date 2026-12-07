import { z } from 'zod';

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
  default: z.boolean().optional(),
});

export const wfAiStageTargetConfigSchema = z.object({
  provider: wfAiProviderNameSchema,
  model: z.string().min(1).optional(),
  backend: wfBackendModeSchema.optional(),
  maxTokens: z.number().int().min(1).optional(),
  outputFormat: z.enum(['json', 'md', 'yaml', 'yml']).optional(),
  timeoutMs: z.number().int().min(0).optional(),
  inactivityTimeoutMs: z.number().int().min(0).optional(),
}).strict();

export const wfPlanStageConfigSchema = wfAiStageTargetConfigSchema.extend({
  figma: z.boolean().optional(),
  skills: z.array(wfPlanSkillNameSchema).optional(),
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

export const wfPlanStepVerificationConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    stallWindow: z.number().int().min(1).optional(),
    mode: wfStepVerificationModeSchema.optional(),
    provider: wfAiProviderNameSchema.optional(),
    model: z.string().min(1).optional(),
    backend: wfBackendModeSchema.optional(),
  })
  .strict()
  .superRefine(requireModelWithProvider);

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

const defaultPortByProtocol: Record<string, number> = { 'http:': 80, 'https:': 443 };

export const resolveUrlPort = (url: string): number => {
  const { port, protocol } = new URL(url);
  return port ? Number(port) : defaultPortByProtocol[protocol] ?? 80;
};

export const wfReviewUiServeConfigSchema = z
  .object({
    command: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65_535).optional(),
    url: z.url().optional(),
    readyTimeoutMs: z.number().int().min(1).optional(),
  })
  .strict()
  .superRefine((serve, ctx) => {
    if (serve.port === undefined || serve.url === undefined) return;
    if (resolveUrlPort(serve.url) === serve.port) return;
    ctx.addIssue({ code: 'custom', path: ['port'], message: 'serve.port must match the port in serve.url' });
  });

export const wfReviewUiConfigSchema = z
  .object({
    serve: wfReviewUiServeConfigSchema.optional(),
    scenarioTimeoutMs: z.number().int().min(1).optional(),
    dismissSelectors: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const wfReviewVerifyUiSchema = z.union([z.boolean(), wfReviewUiConfigSchema]);

export const wfImplementStageConfigSchema = wfAiStageTargetConfigSchema
  .omit({ outputFormat: true })
  .extend({
    figma: z.boolean().optional(),
    stallThresholdForVerificationFix: z.number().int().min(1).optional(),
    models: wfImplementStageModelsConfigSchema.optional(),
    modelRoutingThresholds: wfImplementStageModelRoutingThresholdsConfigSchema.optional(),
    skills: z.array(wfImplementSkillNameSchema).optional(),
    verificationConditions: wfVerificationConditionsConfigSchema.optional(),
    planStepVerification: wfPlanStepVerificationConfigSchema.optional(),
    designConformance: wfDesignConformanceConfigSchema.optional(),
  })
  .strict()
  .superRefine(validatePullStepVerificationProvider);

export const wfReviewStageConfigSchema = wfAiStageTargetConfigSchema.extend({
  sonar: z.boolean().optional(),
  figma: z.boolean().optional(),
  maxDiffLength: z.number().int().min(1).optional(),
  epilogueTimeoutMs: z.number().int().min(0).optional(),
  verifyUi: wfReviewVerifyUiSchema.optional(),
  ui: z.never({ error: 'stages.review.ui was renamed to stages.review.verifyUi' }).optional(),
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
  timeoutMs: z.number().int().min(0).optional(),
  inactivityTimeoutMs: z.number().int().min(0).optional(),
});

export const normalizedPlanStageConfigSchema = normalizedAiStageTargetConfigSchema.extend({
  figma: z.boolean().optional(),
  skills: z.array(z.string()).optional(),
});

export const normalizedReviewStageConfigSchema = normalizedAiStageTargetConfigSchema.extend({
  sonar: z.boolean().optional(),
  figma: z.boolean().optional(),
  maxDiffLength: z.number().int().min(1).optional(),
  epilogueTimeoutMs: z.number().int().min(0).optional(),
  verifyUi: wfReviewVerifyUiSchema.optional(),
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
  timeoutMs: z.number().int().min(0).optional(),
  inactivityTimeoutMs: z.number().int().min(0).optional(),
  verificationConditions: normalizedVerificationConditionsConfigSchema.optional(),
  skills: z.array(z.string()).optional(),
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
export type WfCreateStageConfig = z.infer<typeof wfCreateStageConfigSchema>;
export type WfImplementSkillName = z.infer<typeof wfImplementSkillNameSchema>;
export type WfImplementStageConfig = z.infer<typeof wfImplementStageConfigSchema>;
export type WfImplementStageModelRoutingThresholdsConfig = z.infer<
  typeof wfImplementStageModelRoutingThresholdsConfigSchema
>;
export type WfImplementStageModelsConfig = z.infer<typeof wfImplementStageModelsConfigSchema>;
export type WfPlanSkillName = z.infer<typeof wfPlanSkillNameSchema>;
export type WfPlanStepVerificationConfig = z.infer<typeof wfPlanStepVerificationConfigSchema>;
export type WfPlanStageConfig = z.infer<typeof wfPlanStageConfigSchema>;
export type NormalizedReviewStageConfig = z.infer<typeof normalizedReviewStageConfigSchema>;
export type WfReviewStageConfig = z.infer<typeof wfReviewStageConfigSchema>;
export type WfReviewUiConfig = z.infer<typeof wfReviewUiConfigSchema>;
export type WfReviewVerifyUiConfig = z.infer<typeof wfReviewVerifyUiSchema>;
export type WfStepVerificationMode = z.infer<typeof wfStepVerificationModeSchema>;
export type WfVerificationConditionsConfig = z.infer<typeof wfVerificationConditionsConfigSchema>;
