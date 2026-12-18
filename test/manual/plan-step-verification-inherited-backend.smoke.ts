/**
 * Manual smoke test: an unset planStepVerification.backend resolves through the stage backend,
 * then ai[].backend, then the stage default
 *
 * Run: nr test:manual plan-step-verification-inherited-backend.smoke
 *
 * Scenario: issue:implement runs through the compiled CLI with implement on anthropic/cli. The agent log line
 * `plan-step-verification.assessor-backend provider=<p> model=<m> backend=<b>` shows the resolved backend.
 *
 * Verifies:
 *   1. Another provider whose ai[] entry has backend cli resolves to cli and sends no OpenAI API request
 *   2. Another provider with no ai[] backend resolves to the stage default, agent
 *   3. A model-only block follows the implement stage backend, cli
 *   4. An explicit backend standard wins and sends the assessor request to the OpenAI API stub
 *
 * Wire up: fake claude and temp repo from implement-cli-harness, OPENAI_BASE_URL and ANTHROPIC_BASE_URL point at a
 * local stub, so no real provider is contacted.
 * Teardown: stub server and temp directories are removed.
 */
import { cleanupHarness } from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';
import {
  readAssessorBackendLines,
  requestsTo,
  runImplementAgainstStub,
  setupNestedBackendHarness,
  startRecordingStub,
  stopRecordingStub,
  type NestedBackendCase,
} from './support/nested-backend-scenario';

const { counts, pass, fail } = createReporter();

const anthropicEntry = { provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'k' };
const openaiEntry = { provider: 'openai', model: 'gpt-4.1', apiKey: 'k' };
const openaiBlock = { mode: 'push', provider: 'openai', model: 'gpt-4.1' };

type Scenario = {
  name: string;
  config: NestedBackendCase;
  expectedLine: string;
  expectedOpenAiRequests: 'none' | 'some' | 'unchecked';
};

const scenarios: Scenario[] = [
  {
    name: 'different provider with an ai backend cli',
    config: { ai: [anthropicEntry, { ...openaiEntry, backend: 'cli' }], planStepVerification: openaiBlock },
    expectedLine: 'provider=openai model=gpt-4.1 backend=cli',
    expectedOpenAiRequests: 'none',
  },
  {
    name: 'different provider with no ai backend',
    config: { ai: [anthropicEntry, openaiEntry], planStepVerification: openaiBlock },
    expectedLine: 'provider=openai model=gpt-4.1 backend=agent',
    expectedOpenAiRequests: 'unchecked',
  },
  {
    name: 'model-only block follows the implement stage backend',
    config: {
      ai: [anthropicEntry, openaiEntry],
      planStepVerification: { mode: 'push', model: 'claude-haiku-4-5-20251001' },
    },
    expectedLine: 'provider=implement model=claude-haiku-4-5-20251001 backend=cli',
    expectedOpenAiRequests: 'none',
  },
  {
    name: 'explicit backend standard wins over the ai backend',
    config: {
      ai: [anthropicEntry, { ...openaiEntry, backend: 'cli' }],
      planStepVerification: { ...openaiBlock, backend: 'standard' },
    },
    expectedLine: 'provider=openai model=gpt-4.1 backend=standard',
    expectedOpenAiRequests: 'some',
  },
];

const checkOpenAiRequests = (scenario: Scenario, count: number): void => {
  if (scenario.expectedOpenAiRequests === 'unchecked') return;
  const matches = scenario.expectedOpenAiRequests === 'none' ? count === 0 : count > 0;
  if (matches) pass(`${scenario.name}: ${count} OpenAI chat request(s) as expected`);
  else fail(`${scenario.name}: expected ${scenario.expectedOpenAiRequests} OpenAI chat requests`, `saw ${count}`);
};

const runScenario = async (scenario: Scenario): Promise<void> => {
  const stub = await startRecordingStub();
  const harness = setupNestedBackendHarness('wf-nested-backend-inherit-', scenario.config);
  try {
    await runImplementAgainstStub(harness, stub);
    const lines = readAssessorBackendLines(harness);
    if (lines.some(line => line.includes(scenario.expectedLine))) pass(`${scenario.name}: logged ${scenario.expectedLine}`);
    else fail(`${scenario.name}: expected log line with ${scenario.expectedLine}`, lines.join('\n') || 'no assessor-backend line');
    checkOpenAiRequests(scenario, requestsTo(stub, '/v1/chat/completions').length);
  } finally {
    cleanupHarness(harness);
    await stopRecordingStub(stub);
  }
};

const main = async (): Promise<void> => {
  for (const scenario of scenarios) await runScenario(scenario);
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
