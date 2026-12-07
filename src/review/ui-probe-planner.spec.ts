import { StageAgentService } from '../integrations/ai/stage-agent.service';
import { planUiProbes } from './ui-probe-planner';

const createMockChatTurn = (content: string) => jest.fn().mockResolvedValue({ content });

const callPlanner = (chatTurn: jest.Mock, onProgress?: (line: string) => void) =>
  planUiProbes({
    onProgress,
    stageAgentService: { chatTurn } as unknown as Pick<StageAgentService, 'chatTurn'>,
    diff: 'diff --git a/src/a.vue b/src/a.vue',
    guidelines: ['Accessibility: labels'],
    ticketContext: 'PROJ-1 add a title',
    repoDir: '/repo',
    baseUrl: 'http://127.0.0.1:4173',
  });

describe('planUiProbes', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns the parsed plan and asks chatTurn for a read-only review turn', async () => {
    const plan = { scenarios: [{ name: 'title', route: '/', steps: [{ action: 'expectText', text: 'hello' }] }] };
    const chatTurn = createMockChatTurn(JSON.stringify(plan));
    await expect(callPlanner(chatTurn)).resolves.toEqual(plan);
    expect(chatTurn).toHaveBeenCalledTimes(1);
    const params = chatTurn.mock.calls[0][0];
    expect(params.stage).toBe('review');
    expect(params.repoDir).toBe('/repo');
    expect(params.jsonSchema).toContain('"scenarios"');
    expect(params.responseValidator.label).toEqual(expect.any(String));
  });

  it('names the base URL and every DSL action in the prompt', async () => {
    const chatTurn = createMockChatTurn('{"scenarios":[]}');
    await callPlanner(chatTurn);
    const { userMessage, systemPrompt } = chatTurn.mock.calls[0][0];
    expect(userMessage).toContain('http://127.0.0.1:4173');
    for (const action of ['goto', 'click', 'fill', 'press', 'expectText', 'expectVisible', 'screenshot']) {
      expect(userMessage).toContain(action);
    }
    expect(userMessage).toContain('diff --git a/src/a.vue');
    expect(userMessage).toContain('PROJ-1 add a title');
    expect(systemPrompt).toContain('read-only');
  });

  it('tells the planner to check routes with curl and allows read-only GET requests', async () => {
    const chatTurn = createMockChatTurn('{"scenarios":[]}');
    await callPlanner(chatTurn);
    const { userMessage, systemPrompt } = chatTurn.mock.calls[0][0];
    expect(userMessage).toContain('with curl');
    expect(systemPrompt).toContain('read-only GET requests');
  });

  it('hands the progress callback to chatTurn so planner tool calls are reported', async () => {
    const chatTurn = createMockChatTurn('{"scenarios":[]}');
    const onProgress = jest.fn();
    await callPlanner(chatTurn, onProgress);
    expect(chatTurn.mock.calls[0][0].onProgress).toBe(onProgress);
  });

  it('accepts an empty plan', async () => {
    await expect(callPlanner(createMockChatTurn('{"scenarios":[]}'))).resolves.toEqual({ scenarios: [] });
  });

  it('rejects content that does not match the plan schema', async () => {
    const chatTurn = createMockChatTurn('{"scenarios":[{"name":"x","route":"http://evil","steps":[]}]}');
    await expect(callPlanner(chatTurn)).rejects.toThrow();
  });

  it('rejects content that is not JSON', async () => {
    await expect(callPlanner(createMockChatTurn('not json'))).rejects.toThrow();
  });
});
