import { z } from 'zod';
import { buildSanitisedJsonSchema } from '../../integrations/ai/schema/openai-json-schema';
import { MAX_UI_PROBE_SCENARIOS } from '../constant';
import { uiProbePlanSchema, uiProbeStepSchema } from './ui-probe.schema';

const createMockScenario = (name = 'title') => ({
  name,
  route: '/',
  steps: [{ action: 'expectText', text: 'hello' }],
});

describe('uiProbeStepSchema', () => {
  afterEach(() => jest.restoreAllMocks());

  it('rejects fill without value', () => {
    expect(uiProbeStepSchema.safeParse({ action: 'fill', selector: '#a' }).success).toBe(false);
  });

  it('rejects goto with an absolute url', () => {
    expect(uiProbeStepSchema.safeParse({ action: 'goto', route: 'http://x' }).success).toBe(false);
  });

  it('accepts goto with a rooted route', () => {
    expect(uiProbeStepSchema.safeParse({ action: 'goto', route: '/cart' }).success).toBe(true);
  });

  it('accepts a screenshot step', () => {
    expect(uiProbeStepSchema.safeParse({ action: 'screenshot' }).success).toBe(true);
  });
});

describe('uiProbePlanSchema', () => {
  afterEach(() => jest.restoreAllMocks());

  it('accepts an empty scenario list', () => {
    expect(uiProbePlanSchema.safeParse({ scenarios: [] }).success).toBe(true);
  });

  it('rejects more scenarios than the maximum', () => {
    const scenarios = Array.from({ length: MAX_UI_PROBE_SCENARIOS + 1 }, (_, index) => createMockScenario(`s${index}`));
    expect(uiProbePlanSchema.safeParse({ scenarios }).success).toBe(false);
  });

  it('keeps seven anyOf entries under steps.items after sanitising', () => {
    const sanitised = JSON.parse(buildSanitisedJsonSchema(z.toJSONSchema(uiProbePlanSchema)) ?? '{}');
    const steps = sanitised.properties.scenarios.items.properties.steps;
    expect(steps.items.anyOf).toHaveLength(7);
  });
});
