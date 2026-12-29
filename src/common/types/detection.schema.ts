import { z } from 'zod';
import { planVerificationConfigSchema } from './verification.schema';
import { riskTierSchema } from './risk.schema';

export const ecosystemSchema = z.enum(['node', 'terraform', 'python', 'go']);

export const packageManagerSchema = z.enum(['bun', 'deno', 'pnpm', 'yarn', 'npm']);

export const packageManagerSourceSchema = z.enum([
  'lockfile',
  'packageManager-field',
  'workspace-root',
  'child-dir',
  'fallback',
  'user-installed',
]);

export const workspaceKindSchema = z.enum(['pnpm', 'yarn', 'npm', 'bun', 'lerna', 'deno']);

export const siblingProjectSchema = z.object({ dir: z.string(), ecosystem: ecosystemSchema });

export const nodeFrameworkSchema = z.enum(['jest', 'vitest', 'mocha', 'tap', 'ava']);
export const jsFrameworkSchema = z.enum(['NestJS', 'Express', 'Next.js', 'Nuxt', 'Angular', 'SvelteKit', 'Remix']);
export const diSetupPatternSchema = z.enum(['testing-module', 'factory-function']).nullable();

export const nodeInfraSchema = z.object({
  ecosystem: z.literal('node'),
  dir: z.string().optional(),
  nodeVersionMajor: z.number().nullable(),
  hasNodeTest: z.boolean(),
  frameworks: z.array(nodeFrameworkSchema),
  scripts: z.record(z.string(), z.string()),
  allScriptNames: z.array(z.string()),
  testPatterns: z
    .object({
      fileSuffix: z.enum(['.spec', '.test', 'mixed']),
      mockPrefix: z.string().nullable(),
      mockFactoryPrefix: z.string().nullable(),
      describeStyle: z.enum(['flat', 'nested']),
      helperPaths: z.array(z.string()),
      mockCleanup: z.object({
        namespace: z.string(),
        method: z.enum(['restoreAllMocks', 'resetAllMocks', 'clearAllMocks']),
      }).nullable(),
      diSetupPattern: diSetupPatternSchema,
      errorHandlerExits: z.boolean(),
    })
    .optional(),
});

export const terraformInfraSchema = z.object({
  ecosystem: z.literal('terraform'),
  dir: z.string().optional(),
  hasTfFiles: z.boolean(),
  hasBackendConfig: z.boolean(),
});

export const pythonInfraSchema = z.object({
  ecosystem: z.literal('python'),
  dir: z.string().optional(),
  frameworks: z.array(z.enum(['pytest', 'unittest', 'tox', 'nox'])),
  hasRequirementsTxt: z.boolean(),
});

export const goInfraSchema = z.object({
  ecosystem: z.literal('go'),
  dir: z.string().optional(),
  hasGoMod: z.boolean(),
});

export const ecosystemInfraSchema = z.union([nodeInfraSchema, terraformInfraSchema, pythonInfraSchema, goInfraSchema]);

export const testInfraContextSchema = z.object({
  ecosystems: z.array(ecosystemInfraSchema),
  primary: ecosystemSchema.nullable(),
});

export const repoLanguageSchema = z.enum(['typescript', 'javascript', 'go', 'python', 'terraform', 'unknown']);

export const gitHooksContextSchema = z.object({
  tool: z.enum(['lefthook', 'husky', 'simple-git-hooks']),
  hooks: z.record(z.string(), z.array(z.string())),
});

export const uiPatternExemplarSchema = z.object({
  pattern: z.string(),
  found: z.boolean(),
  files: z.array(z.string()),
});

export const elementClassConventionSchema = z.object({
  element: z.string(),
  modalClasses: z.string(),
  occurrences: z.number(),
  totalSamples: z.number(),
  confidence: z.enum(['high', 'low']),
  files: z.array(z.string()),
});

export const globalStyleSignalSchema = z.enum(['custom-properties', 'global-selectors', 'base-element-styles']);

export const globalStyleFileSchema = z.object({
  file: z.string(),
  signals: z.array(globalStyleSignalSchema),
});

const toolConfigSchema = z.object({
  tool: z.string(),
  keyRules: z.record(z.string(), z.unknown()),
});

export const designSystemContextSchema = z.object({
  framework: z.enum(['nuxt', 'next', 'react', 'vue']).nullable(),
  configFile: z.string().nullable(),
  tailwindConfig: z
    .object({ path: z.string().nullable(), mode: z.enum(['legacy-file', 'inline-theme', 'css-variables']).nullable() })
    .nullable(),
  darkModeConvention: z.enum(['tailwind-dark', 'data-theme-attr']).nullable(),
  componentLibrary: z.string().nullable(),
  hasStorybook: z.boolean(),
  interactionPatterns: z.array(uiPatternExemplarSchema).default([]),
  classConventions: z.array(elementClassConventionSchema).default([]),
  globalStyleFiles: z.array(globalStyleFileSchema).default([]),
  hasUiEnvironment: z.boolean(),
});

export const workspacePackageSchema = z.object({
  name: z.string(),
  dir: z.string(),
  frameworks: z.array(jsFrameworkSchema),
  keyDependencies: z.array(z.string()),
  designSystem: designSystemContextSchema.optional(),
  linter: toolConfigSchema.nullable(),
  formatter: toolConfigSchema.nullable(),
});

export const repoConventionsContextSchema = z.object({
  language: repoLanguageSchema,
  linter: toolConfigSchema.nullable(),
  formatter: toolConfigSchema.nullable(),
  typescript: z
    .object({
      strict: z.boolean(),
      module: z.string(),
      target: z.string(),
      paths: z.record(z.string(), z.array(z.string())),
    })
    .nullable(),
  go: z.object({ modulePath: z.string() }).nullable(),
  python: z
    .object({
      tool: z.string(),
      keySettings: z.record(z.string(), z.unknown()),
    })
    .nullable(),
  terraform: z
    .object({
      providers: z.array(z.string()),
      backend: z.string().nullable(),
      modulePaths: z.array(z.string()),
    })
    .nullable(),
  folderStructure: z.array(z.string()),
  namingPattern: z.enum(['camelCase', 'kebab-case', 'PascalCase', 'mixed']),
  frameworks: z.array(jsFrameworkSchema).default([]),
  importStyle: z.enum(['commonjs', 'esm', 'unknown']),
  keyDependencies: z.array(z.string()),
  errorHandlingPaths: z.array(z.string()),
  packageManager: packageManagerSchema.default('npm'),
  packageManagerSource: packageManagerSourceSchema.optional(),
  packageManagerUnavailable: z.boolean().optional(),
  projectRoot: z.string().optional(),
  workspaceRoot: z.string().optional(),
  workspaceKind: workspaceKindSchema.optional(),
  workspaceMembers: z.array(z.object({ dir: z.string(), name: z.string() })).optional(),
  workspacePackages: z.array(workspacePackageSchema).optional(),
  siblingProjects: z.array(siblingProjectSchema).optional(),
  toolchainWarnings: z.array(z.string()).optional(),
  gitHooks: z.array(gitHooksContextSchema).default([]),
  designSystem: designSystemContextSchema.optional(),
});

export const priorPlanSummarySchema = z.object({
  title: z.string(),
  summary: z.string(),
  filename: z.string(),
  artifactPath: z.string(),
  keywords: z.array(z.string()),
  topicKeywords: z.array(z.string()).optional(),
  steps: z.array(z.string()).optional(),
  action: z.enum(['feature', 'fix', 'investigate']),
  estimatedComplexity: riskTierSchema.optional(),
  ticketKey: z.string().nullable(),
});

export const priorPlanContextSchema = z.object({
  plans: z.array(priorPlanSummarySchema),
  repoName: z.string(),
});

export const sourceSnippetSchema = z.object({
  filePath: z.string(),
  content: z.string(),
});

export const planCorrelationMatchSchema = z.object({
  summary: z.string(),
  filename: z.string(),
  action: z.enum(['feature', 'fix', 'investigate']),
  estimatedComplexity: riskTierSchema.optional(),
  overlapScore: z.number(),
  sharedKeywords: z.array(z.string()),
  sharedTopics: z.array(z.string()).optional(),
  matchSource: z.enum(['keyword', 'topic', 'both']).default('keyword'),
  affectedFiles: z.array(z.string()).optional(),
  affectedFilesContext: z.array(z.string()).optional(),
  risks: z.array(z.string()).optional(),
  verification: planVerificationConfigSchema.optional(),
  sourceSnippets: z.array(sourceSnippetSchema),
  unreadablePaths: z.array(z.string()).optional(),
});

export const planCorrelationResultSchema = z.object({
  matches: z.array(planCorrelationMatchSchema),
  repoName: z.string(),
});

export const crossRepoPatternSchema = z.object({
  repoName: z.string(),
  deltas: z.array(z.string()),
  conventions: repoConventionsContextSchema.optional(),
});

export const crossRepoContextSchema = z.object({
  patterns: z.array(crossRepoPatternSchema),
});

export type CrossRepoContext = z.infer<typeof crossRepoContextSchema>;
export type DiSetupPattern = z.infer<typeof diSetupPatternSchema>;
export type CrossRepoPattern = z.infer<typeof crossRepoPatternSchema>;
export type Ecosystem = z.infer<typeof ecosystemSchema>;
export type PackageManager = z.infer<typeof packageManagerSchema>;
export type PackageManagerSource = z.infer<typeof packageManagerSourceSchema>;
export type SiblingProject = z.infer<typeof siblingProjectSchema>;
export type EcosystemInfra = z.infer<typeof ecosystemInfraSchema>;
export type GitHooksContext = z.infer<typeof gitHooksContextSchema>;
export type GoInfra = z.infer<typeof goInfraSchema>;
export type NodeFramework = z.infer<typeof nodeFrameworkSchema>;
export type JsFramework = z.infer<typeof jsFrameworkSchema>;
export type WorkspacePackage = z.infer<typeof workspacePackageSchema>;
export type NodeInfra = z.infer<typeof nodeInfraSchema>;
export type PlanCorrelationMatch = z.infer<typeof planCorrelationMatchSchema>;
export type PlanCorrelationResult = z.infer<typeof planCorrelationResultSchema>;
export type PriorPlanContext = z.infer<typeof priorPlanContextSchema>;
export type PriorPlanSummary = z.infer<typeof priorPlanSummarySchema>;
export type PythonInfra = z.infer<typeof pythonInfraSchema>;
export type RepoConventionsContext = z.infer<typeof repoConventionsContextSchema>;
export type RepoLanguage = z.infer<typeof repoLanguageSchema>;
export type SourceSnippet = z.infer<typeof sourceSnippetSchema>;
export type TerraformInfra = z.infer<typeof terraformInfraSchema>;
export type TestInfraContext = z.infer<typeof testInfraContextSchema>;
export type UiPatternExemplar = z.infer<typeof uiPatternExemplarSchema>;
export type ElementClassConvention = z.infer<typeof elementClassConventionSchema>;
