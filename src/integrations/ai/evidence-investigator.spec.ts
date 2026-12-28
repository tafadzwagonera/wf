import { DEFAULT_OPENAI_MECHANICAL_MODEL } from '../../common/constants';
import {
  evidenceInvestigator,
  readOnlyTools,
  renderClaudeCliAgents,
  renderClaudeSdkAgents,
  renderCodexRoleToml,
  renderCodexRoleConfigArgs,
  resolveInvestigatorModel,
} from './evidence-investigator';
import { investigatorSubAgentInstructions } from './prompt-fragments';

describe('evidence investigator profile', () => {
  it('is a neutral profile named wf-investigator', () => {
    expect(evidenceInvestigator).toStrictEqual({
      name: 'wf-investigator',
      readOnlyTools: ['Read', 'Glob', 'Grep'],
      instructions: investigatorSubAgentInstructions,
    });
  });

  it('allows only Read, Glob and Grep and never Bash', () => {
    expect(readOnlyTools).toStrictEqual(['Read', 'Glob', 'Grep']);
    expect(readOnlyTools).not.toContain('Bash');
  });

  it.each([
    ['anthropic', 'haiku'],
    ['openai', DEFAULT_OPENAI_MECHANICAL_MODEL],
  ] as const)('resolves the %s cheap model to %s', (provider, model) => {
    expect(resolveInvestigatorModel(provider)).toBe(model);
  });
});

describe('renderers', () => {
  it('renders the Claude CLI agents JSON with haiku and read-only tools', () => {
    expect(JSON.parse(renderClaudeCliAgents())).toStrictEqual({
      'wf-investigator': {
        description: expect.any(String),
        prompt: investigatorSubAgentInstructions,
        tools: ['Read', 'Glob', 'Grep'],
        model: 'haiku',
      },
    });
  });

  it('renders the same definition as an object for the Claude SDK', () => {
    expect(renderClaudeSdkAgents()).toStrictEqual(JSON.parse(renderClaudeCliAgents()));
  });

  it('renders a Codex role file pinned to the cheap OpenAI model and a read-only sandbox', () => {
    const toml = renderCodexRoleToml();
    expect(toml).toContain(`model = "${DEFAULT_OPENAI_MECHANICAL_MODEL}"`);
    expect(toml).toContain('sandbox_mode = "read-only"');
    expect(toml).toContain('developer_instructions = ');
  });

  it('renders Codex -c overrides pointing at the role file', () => {
    expect(renderCodexRoleConfigArgs('/tmp/role.toml')).toStrictEqual([
      '-c', expect.stringMatching(/^agents\.wf_investigator\.description=".+"$/),
      '-c', 'agents.wf_investigator.config_file="/tmp/role.toml"',
    ]);
  });
});
