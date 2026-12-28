import { estimateAnthropicModelUsageCost, estimateLlmCostUsd, formatLlmCostLine } from './llm-cost';

describe('estimateLlmCostUsd', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('null guards', () => {
    it('returns null when provider is undefined', () => {
      expect(estimateLlmCostUsd(undefined, 'claude-sonnet-4-6', { uncachedInputTokens: 1000, outputTokens: 500 })).toBeNull();
    });

    it('returns null when model is undefined', () => {
      expect(estimateLlmCostUsd('anthropic', undefined, { uncachedInputTokens: 1000, outputTokens: 500 })).toBeNull();
    });

    it('returns null when usage is undefined', () => {
      expect(estimateLlmCostUsd('anthropic', 'claude-sonnet-4-6', undefined)).toBeNull();
    });

    it('returns null for an unsupported provider', () => {
      expect(estimateLlmCostUsd('google', 'gemini-1.5-pro', { uncachedInputTokens: 1000, outputTokens: 500 })).toBeNull();
    });

    it('returns null for an unmatched anthropic model', () => {
      expect(estimateLlmCostUsd('anthropic', 'claude-unknown-99', { uncachedInputTokens: 1000, outputTokens: 500 })).toBeNull();
    });
  });

  describe('anthropic pricing', () => {
    it.each([
      ['claude-haiku-4-5', 1_000_000, 1_000_000, 1, 5],
      ['claude-haiku-4-5-20251001', 1_000_000, 0, 1, 0],
      ['claude-haiku-5-5', 100_000, 100_000, 0.01, 0.05],
      ['claude-sonnet-4-6', 1_000_000, 1_000_000, 3, 15],
      ['claude-sonnet-5', 2_000_000, 1_000_000, 4, 10],
      ['claude-opus-5', 1_000_000, 1_000_000, 5, 25],
      ['claude-sonnet-5-20261001', 1_000_000, 0, 2, 0],
    ])('prices %s split into input and output', (model, uncachedInputTokens, outputTokens, inputUsd, outputUsd) => {
      const estimate = estimateLlmCostUsd('anthropic', model, { uncachedInputTokens, outputTokens });
      expect(estimate?.inputUsd).toBeCloseTo(inputUsd, 5);
      expect(estimate?.outputUsd).toBeCloseTo(outputUsd, 5);
      expect(estimate?.totalUsd).toBeCloseTo(inputUsd + outputUsd, 5);
    });

    it.each([
      ['at the 100K boundary', 100_000, 0, 0.01, 0.05],
      ['one token past the 100K boundary', 100_001, 0, 0.0500005, 0.25000],
    ])('prices claude-haiku-5-5 %s', (_label, uncachedInputTokens, cachedInputTokens, inputUsd, outputUsd) => {
      const estimate = estimateLlmCostUsd('anthropic', 'claude-haiku-5-5', {
        uncachedInputTokens,
        cachedInputTokens,
        outputTokens: 100_000,
      });
      expect(estimate?.inputUsd).toBeCloseTo(inputUsd, 6);
      expect(estimate?.outputUsd).toBeCloseTo(outputUsd, 6);
    });

    it('counts cached and cache creation tokens toward the long-prompt threshold', () => {
      const estimate = estimateLlmCostUsd('anthropic', 'claude-haiku-5-5', {
        uncachedInputTokens: 40_000,
        cachedInputTokens: 40_000,
        cacheCreationInputTokens: 40_000,
        outputTokens: 0,
      });
      expect(estimate?.inputUsd).toBeCloseTo(0.04 * 0.5 + 0.04 * 0.05 + 0.04 * 0.625, 6);
    });

    it('keeps inputUsd positive when cached tokens exceed uncached tokens', () => {
      const estimate = estimateLlmCostUsd('anthropic', 'claude-sonnet-5-5', {
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 5_000_000,
        outputTokens: 0,
      });
      expect(estimate?.inputUsd).toBeCloseTo(2 + 5 * 0.2, 5);
    });

    it('prices cache creation tokens at 1.25x the input rate', () => {
      const estimate = estimateLlmCostUsd('anthropic', 'claude-sonnet-5-5', {
        uncachedInputTokens: 0,
        cacheCreationInputTokens: 1_000_000,
        outputTokens: 0,
      });
      expect(estimate?.inputUsd).toBeCloseTo(2.5, 5);
    });

    it('prices null cache fields as uncached only', () => {
      const estimate = estimateLlmCostUsd('anthropic', 'claude-sonnet-5-5', {
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: null,
        cacheCreationInputTokens: null,
        outputTokens: 1_000_000,
      });
      expect(estimate?.inputUsd).toBeCloseTo(2, 5);
      expect(estimate?.outputUsd).toBeCloseTo(10, 5);
    });
  });

  describe('openai pricing', () => {
    it('estimates cost for gpt-4.1-mini', () => {
      const estimate = estimateLlmCostUsd('openai', 'gpt-4.1-mini', {
        uncachedInputTokens: 100_000,
        cachedInputTokens: 0,
        outputTokens: 10_000,
      });
      expect(estimate?.inputUsd).toBeCloseTo(0.04, 4);
      expect(estimate?.outputUsd).toBeCloseTo(0.016, 4);
      expect(estimate?.totalUsd).toBeCloseTo(0.056, 4);
    });

    it('discounts cached input tokens', () => {
      const estimate = estimateLlmCostUsd('openai', 'gpt-4.1-mini', {
        uncachedInputTokens: 40_000,
        cachedInputTokens: 60_000,
        outputTokens: 10_000,
      });
      expect(estimate?.totalUsd).toBeCloseTo(0.038, 4);
    });

    it('estimates cost for gpt-4.1', () => {
      const estimate = estimateLlmCostUsd('openai', 'gpt-4.1', {
        uncachedInputTokens: 50_000,
        cachedInputTokens: 0,
        outputTokens: 5_000,
      });
      expect(estimate?.totalUsd).toBeCloseTo(0.14, 4);
    });

    it('returns null for unknown models', () => {
      expect(estimateLlmCostUsd('openai', 'gpt-99', { uncachedInputTokens: 100_000, outputTokens: 10_000 })).toBeNull();
    });
  });
});

describe('estimateAnthropicModelUsageCost', () => {
  it('sums priced entries across models', () => {
    const estimate = estimateAnthropicModelUsageCost({
      'claude-sonnet-5-5': { inputTokens: 1_000_000, outputTokens: 1_000_000 },
      'claude-haiku-4-5-20251001': { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    });
    expect(estimate?.inputUsd).toBeCloseTo(3, 5);
    expect(estimate?.outputUsd).toBeCloseTo(15, 5);
    expect(estimate?.totalUsd).toBeCloseTo(18, 5);
  });

  it('skips unpriced entries', () => {
    const estimate = estimateAnthropicModelUsageCost({
      'claude-sonnet-5-5': { inputTokens: 1_000_000, outputTokens: 0 },
      'gpt-5.6-terra': { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    });
    expect(estimate?.totalUsd).toBeCloseTo(2, 5);
  });

  it('prices cache read and creation tokens', () => {
    const estimate = estimateAnthropicModelUsageCost({
      'claude-sonnet-5-5': {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 1_000_000,
        cacheCreationInputTokens: 1_000_000,
      },
    });
    expect(estimate?.inputUsd).toBeCloseTo(0.2 + 2.5, 5);
  });

  it('returns null when no entry is priced', () => {
    expect(estimateAnthropicModelUsageCost({ 'gpt-5.6-terra': { inputTokens: 10, outputTokens: 10 } })).toBeNull();
  });

  it('returns null when modelUsage is undefined', () => {
    expect(estimateAnthropicModelUsageCost(undefined)).toBeNull();
  });
});

describe('formatLlmCostLine', () => {
  const parseLine = (line: string) => {
    const match = /^ {2}\[(.+)\] (.+): input \(USD \$(\d+\.\d{4})\) \/ output \(USD \$(\d+\.\d{4})\)$/.exec(line);
    return { label: match?.[1], heading: match?.[2], inputUsd: Number(match?.[3]), outputUsd: Number(match?.[4]) };
  };

  it.each([
    ['Cost', 'Cost'],
    ['Pass 2 cost', 'Pass 2 cost'],
  ])('formats heading %s with both numbers at four decimals', (heading, expectedHeading) => {
    const line = formatLlmCostLine({
      label: 'claude-agent-sdk',
      heading,
      estimate: { inputUsd: 2.44512, outputUsd: 11.38854, totalUsd: 13.83366 },
    });
    expect(parseLine(line)).toEqual({
      label: 'claude-agent-sdk',
      heading: expectedHeading,
      inputUsd: 2.4451,
      outputUsd: 11.3885,
    });
  });
});
