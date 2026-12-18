/**
 * Manual smoke test: models that reject temperature are sent no temperature field through the compiled CLI
 *
 * Run: nr test:manual adapter-temperature-restricted-models.smoke
 *
 * Scenario: issue:implement runs the plan-step assessor on the standard backend with one model per run. A local
 * stub records the raw request body the provider adapter sends.
 *
 * Verifies:
 *   1. The stub receives at least one request for the model on /v1/chat/completions (OpenAI)
 *      or /v1/messages (Anthropic)
 *   2. Restricted models (gpt-6.1-terra, gpt-6.1-sol, gpt-10, o3-mini, claude-haiku-5-5, claude-opus-5-5,
 *      claude-sonnet-5-5) are sent no `temperature` property
 *   3. Unrestricted OpenAI models (gpt-4.1, gpt-4o) are sent temperature 0, and unrestricted Anthropic models
 *      (claude-haiku-4-5-20251001, claude-sonnet-4-6) are sent a numeric temperature
 *
 * Wire up: fake claude and temp repo from implement-cli-harness; OPENAI_BASE_URL and ANTHROPIC_BASE_URL point at a
 * local stub, so no real provider is contacted.
 * Teardown: stub server and temp directories are removed.
 */
import { cleanupHarness } from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';
import {
  requestsTo,
  runImplementAgainstStub,
  setupNestedBackendHarness,
  startRecordingStub,
  stopRecordingStub,
  type RecordingStub,
  type StubRequest,
} from './support/nested-backend-scenario';

const { counts, pass, fail } = createReporter();

const ai = [
  { provider: 'anthropic', model: 'claude-sonnet-4-6', default: true, apiKey: 'k' },
  { provider: 'openai', model: 'gpt-4.1', apiKey: 'k' },
];

type Provider = 'openai' | 'anthropic';

type Case = { provider: Provider; model: string; restricted: boolean };

const endpointByProvider: Record<Provider, string> = {
  openai: '/v1/chat/completions',
  anthropic: '/v1/messages',
};

const cases: Case[] = [
  ...['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-10', 'o3-mini'].map(model => ({ provider: 'openai' as const, model, restricted: true })),
  ...['gpt-4.1', 'gpt-4o'].map(model => ({ provider: 'openai' as const, model, restricted: false })),
  ...['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5'].map(model => ({
    provider: 'anthropic' as const, model, restricted: true,
  })),
  ...['claude-haiku-4-5-20251001', 'claude-sonnet-4-6'].map(model => ({
    provider: 'anthropic' as const, model, restricted: false,
  })),
];

const requestsForModel = (stub: RecordingStub, testCase: Case): StubRequest[] =>
  requestsTo(stub, endpointByProvider[testCase.provider]).filter(request => request.body.model === testCase.model);

const hasExpectedTemperature = (testCase: Case, request: StubRequest): boolean => {
  if (testCase.restricted) return !('temperature' in request.body);
  return testCase.provider === 'openai' ? request.body.temperature === 0 : typeof request.body.temperature === 'number';
};

const describeExpectation = (testCase: Case): string => {
  if (testCase.restricted) return 'without temperature';
  return testCase.provider === 'openai' ? 'with temperature 0' : 'with a temperature';
};

const checkRequests = (testCase: Case, requests: StubRequest[]): void => {
  const label = `${testCase.provider} ${testCase.model}`;
  if (requests.length === 0) {
    fail(`${label}: no request reached ${endpointByProvider[testCase.provider]}`);
    return;
  }
  const offenders = requests.filter(request => !hasExpectedTemperature(testCase, request));
  if (offenders.length === 0) {
    pass(`${label}: ${requests.length} request(s) ${describeExpectation(testCase)}`);
    return;
  }
  fail(`${label}: expected requests ${describeExpectation(testCase)}`, JSON.stringify(offenders[0].body).slice(0, 300));
};

const runCase = async (testCase: Case): Promise<void> => {
  const stub = await startRecordingStub();
  const harness = setupNestedBackendHarness('wf-temperature-', {
    ai,
    planStepVerification: { mode: 'push', provider: testCase.provider, model: testCase.model, backend: 'standard' },
  });
  try {
    await runImplementAgainstStub(harness, stub);
    checkRequests(testCase, requestsForModel(stub, testCase));
  } finally {
    cleanupHarness(harness);
    await stopRecordingStub(stub);
  }
};

const main = async (): Promise<void> => {
  for (const testCase of cases) await runCase(testCase);
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
