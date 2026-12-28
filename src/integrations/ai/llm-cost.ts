const PER_MILLION_TOKENS = 1_000_000;

/**
 * Prompt size in tokens above which Claude Haiku 5.5 bills its long-prompt rates, taken from Anthropic's published
 * pricing ("up to 100K tokens" is the standard rate).
 */
const HAIKU_5_5_LONG_PROMPT_THRESHOLD_TOKENS = 100_000;

type AnthropicRates = {
  inputPerMTok: number;
  cachedInputPerMTok: number;
  cacheCreationPerMTok: number;
  outputPerMTok: number;
};

type AnthropicModelPricing = AnthropicRates & {
  prefix: string;
  longPrompt?: AnthropicRates & { aboveInputTokens: number };
};

const createAnthropicRates = (inputPerMTok: number, outputPerMTok: number): AnthropicRates => ({
  inputPerMTok,
  cachedInputPerMTok: inputPerMTok * 0.1,
  cacheCreationPerMTok: inputPerMTok * 1.25,
  outputPerMTok,
});

const createAnthropicPricing = (
  prefix: string,
  inputPerMTok: number,
  outputPerMTok: number,
  longPrompt?: { aboveInputTokens: number; inputPerMTok: number; outputPerMTok: number },
): AnthropicModelPricing => ({
  prefix,
  ...createAnthropicRates(inputPerMTok, outputPerMTok),
  ...(longPrompt && {
    longPrompt: {
      aboveInputTokens: longPrompt.aboveInputTokens,
      ...createAnthropicRates(longPrompt.inputPerMTok, longPrompt.outputPerMTok),
    },
  }),
});

const anthropicPricing: AnthropicModelPricing[] = [
  createAnthropicPricing('claude-haiku-4-5', 1, 5),
  createAnthropicPricing('claude-haiku-5-5', 0.1, 0.5, {
    aboveInputTokens: HAIKU_5_5_LONG_PROMPT_THRESHOLD_TOKENS,
    inputPerMTok: 0.5,
    outputPerMTok: 2.5,
  }),
  createAnthropicPricing('claude-sonnet-5', 2, 10),
  createAnthropicPricing('claude-sonnet-4', 3, 15),
  createAnthropicPricing('claude-opus-5', 5, 25),
];

type OpenAiModelPricing = { inputPerMToken: number; cachedInputPerMToken: number; outputPerMToken: number };

const openaiPricing: Record<string, OpenAiModelPricing> = {
  'gpt-4.1': { inputPerMToken: 2, cachedInputPerMToken: 0.5, outputPerMToken: 8 },
  'gpt-4.1-mini': { inputPerMToken: 0.4, cachedInputPerMToken: 0.1, outputPerMToken: 1.6 },
  'gpt-4.1-nano': { inputPerMToken: 0.1, cachedInputPerMToken: 0.025, outputPerMToken: 0.4 },
  'o4-mini': { inputPerMToken: 1.1, cachedInputPerMToken: 0.275, outputPerMToken: 4.4 },
  'gpt-4o': { inputPerMToken: 2.5, cachedInputPerMToken: 1.25, outputPerMToken: 10 },
  'gpt-4o-mini': { inputPerMToken: 0.15, cachedInputPerMToken: 0.075, outputPerMToken: 0.6 },
  'gpt-5-mini': { inputPerMToken: 0.25, cachedInputPerMToken: 0.025, outputPerMToken: 2 },
  'gpt-5.1-codex-mini': { inputPerMToken: 0.25, cachedInputPerMToken: 0.025, outputPerMToken: 2 },
};

export type LlmCostEstimate = { inputUsd: number; outputUsd: number; totalUsd: number };

export type LlmTokenUsage = {
  uncachedInputTokens: number;
  cachedInputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
  outputTokens: number;
};

export type AnthropicModelUsage = Record<string, {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number | null;
  cacheCreationInputTokens?: number | null;
}>;

const toEstimate = (inputUsd: number, outputUsd: number): LlmCostEstimate => ({
  inputUsd,
  outputUsd,
  totalUsd: inputUsd + outputUsd,
});

const estimateOpenAiCost = (model: string, usage: LlmTokenUsage): LlmCostEstimate | null => {
  const pricing = openaiPricing[model];
  if (!pricing) return null;
  const inputUsd = (usage.uncachedInputTokens / PER_MILLION_TOKENS) * pricing.inputPerMToken
    + ((usage.cachedInputTokens ?? 0) / PER_MILLION_TOKENS) * pricing.cachedInputPerMToken;
  return toEstimate(inputUsd, (usage.outputTokens / PER_MILLION_TOKENS) * pricing.outputPerMToken);
};

const resolveAnthropicRates = (pricing: AnthropicModelPricing, usage: LlmTokenUsage): AnthropicRates => {
  const { longPrompt } = pricing;
  const promptTokens = usage.uncachedInputTokens
    + (usage.cachedInputTokens ?? 0)
    + (usage.cacheCreationInputTokens ?? 0);
  return longPrompt && promptTokens > longPrompt.aboveInputTokens ? longPrompt : pricing;
};

const estimateAnthropicCost = (model: string, usage: LlmTokenUsage): LlmCostEstimate | null => {
  const modelPricing = anthropicPricing.find(p => model.startsWith(p.prefix));
  if (!modelPricing) return null;
  const pricing = resolveAnthropicRates(modelPricing, usage);
  const inputUsd = (usage.uncachedInputTokens / PER_MILLION_TOKENS) * pricing.inputPerMTok
    + ((usage.cachedInputTokens ?? 0) / PER_MILLION_TOKENS) * pricing.cachedInputPerMTok
    + ((usage.cacheCreationInputTokens ?? 0) / PER_MILLION_TOKENS) * pricing.cacheCreationPerMTok;
  return toEstimate(inputUsd, (usage.outputTokens / PER_MILLION_TOKENS) * pricing.outputPerMTok);
};

/**
 * Estimates the USD cost of an LLM call, split into input and output, from provider, model, and token buckets.
 * Returns null when inputs are missing, the provider is unsupported, or the model is unrecognised.
 */
export const estimateLlmCostUsd = (
  provider: string | undefined,
  model: string | undefined,
  usage: LlmTokenUsage | undefined,
): LlmCostEstimate | null => {
  if (!provider || !model || !usage) return null;
  if (provider === 'openai') return estimateOpenAiCost(model, usage);
  if (provider === 'anthropic') return estimateAnthropicCost(model, usage);
  return null;
};

const sumEstimates = (estimates: LlmCostEstimate[]): LlmCostEstimate =>
  estimates.reduce(
    (sum, estimate) => toEstimate(sum.inputUsd + estimate.inputUsd, sum.outputUsd + estimate.outputUsd),
    toEstimate(0, 0),
  );

const estimateModelUsageEntry = (
  model: string,
  usage: AnthropicModelUsage[string],
): LlmCostEstimate | null => estimateLlmCostUsd('anthropic', model, {
  uncachedInputTokens: usage.inputTokens,
  cachedInputTokens: usage.cacheReadInputTokens,
  cacheCreationInputTokens: usage.cacheCreationInputTokens,
  outputTokens: usage.outputTokens,
});

/**
 * Sums the estimates of every priced entry in a Claude result's modelUsage.
 * Returns null when modelUsage is absent or no entry has a known price.
 */
export const estimateAnthropicModelUsageCost = (
  modelUsage: AnthropicModelUsage | undefined,
): LlmCostEstimate | null => {
  if (!modelUsage) return null;
  const estimates = Object.entries(modelUsage)
    .map(([model, usage]) => estimateModelUsageEntry(model, usage))
    .filter((estimate): estimate is LlmCostEstimate => estimate !== null);
  return estimates.length === 0 ? null : sumEstimates(estimates);
};

export const formatLlmCostLine = (
  { label, heading, estimate }: { label: string; heading: string; estimate: LlmCostEstimate },
): string => {
  const inputUsd = estimate.inputUsd.toFixed(4);
  const outputUsd = estimate.outputUsd.toFixed(4);
  return `  [${label}] ${heading}: input (USD $${inputUsd}) / output (USD $${outputUsd})`;
};
