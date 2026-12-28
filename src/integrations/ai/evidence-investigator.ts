import { DEFAULT_OPENAI_MECHANICAL_MODEL } from '../../common/constants';
import type { WfAiProviderName } from '../../config/public-config';
import { INVESTIGATOR_AGENT_NAME, investigatorSubAgentInstructions } from './prompt-fragments';

const ANTHROPIC_INVESTIGATOR_MODEL = 'haiku';
const INVESTIGATOR_DESCRIPTION
  = 'Read-only investigator. Reports file:line evidence with exact quotes for one brief; never judges severity.';
export const CODEX_ROLE_KEY = 'wf_investigator';

export const readOnlyTools = ['Read', 'Glob', 'Grep'] as const;

export const evidenceInvestigator = {
  name: INVESTIGATOR_AGENT_NAME,
  readOnlyTools,
  instructions: investigatorSubAgentInstructions,
} as const;

export const resolveInvestigatorModel = (provider: WfAiProviderName): string =>
  provider === 'openai' ? DEFAULT_OPENAI_MECHANICAL_MODEL : ANTHROPIC_INVESTIGATOR_MODEL;

export const renderClaudeSdkAgents = () => ({
  [evidenceInvestigator.name]: {
    description: INVESTIGATOR_DESCRIPTION,
    prompt: evidenceInvestigator.instructions,
    tools: [...evidenceInvestigator.readOnlyTools],
    model: resolveInvestigatorModel('anthropic'),
  },
});

export const renderClaudeCliAgents = (): string => JSON.stringify(renderClaudeSdkAgents());

export const renderCodexRoleToml = (): string => [
  `model = ${JSON.stringify(resolveInvestigatorModel('openai'))}`,
  'sandbox_mode = "read-only"',
  `developer_instructions = ${JSON.stringify(evidenceInvestigator.instructions)}`,
  '',
].join('\n');

export const renderCodexRoleConfigArgs = (configFilePath: string): string[] => [
  '-c', `agents.${CODEX_ROLE_KEY}.description=${JSON.stringify(INVESTIGATOR_DESCRIPTION)}`,
  '-c', `agents.${CODEX_ROLE_KEY}.config_file=${JSON.stringify(configFilePath)}`,
];
