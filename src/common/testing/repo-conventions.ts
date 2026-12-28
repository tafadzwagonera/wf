import type { RepoConventionsContext } from '../types/detection.schema';

type DesignSystemContext = NonNullable<RepoConventionsContext['designSystem']>;

const createDefaultDesignSystem = (): DesignSystemContext => ({
  framework: null,
  configFile: null,
  tailwindConfig: null,
  darkModeConvention: null,
  componentLibrary: null,
  hasStorybook: false,
  interactionPatterns: [],
  classConventions: [],
  globalStyleFiles: [],
  hasUiEnvironment: false,
});

export const createMockDesignSystem = (overrides: Partial<DesignSystemContext> = {}): DesignSystemContext => ({
  ...createDefaultDesignSystem(),
  ...overrides,
});

type ToolKeys = 'language' | 'linter' | 'formatter' | 'typescript' | 'go' | 'python' | 'terraform' | 'packageManager';

const createDefaultToolConventions = (): Pick<RepoConventionsContext, ToolKeys> => ({
  language: 'typescript',
  linter: null,
  formatter: null,
  typescript: null,
  go: null,
  python: null,
  terraform: null,
  packageManager: 'npm',
});

const createDefaultStyleConventions = (): Omit<RepoConventionsContext, ToolKeys> => ({
  folderStructure: [],
  namingPattern: 'kebab-case',
  frameworks: [],
  importStyle: 'esm',
  keyDependencies: [],
  errorHandlingPaths: [],
  gitHooks: [],
});

export const createMockRepoConventions = (overrides: Partial<RepoConventionsContext> = {}): RepoConventionsContext => ({
  ...createDefaultToolConventions(),
  ...createDefaultStyleConventions(),
  ...overrides,
});
