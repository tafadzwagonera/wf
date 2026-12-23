import type { WfAiProviderName, WfBackendMode } from '../common/types/config.schema';
import { isAgentProvider, isStageBackend, resolveNestedBlockBackend } from './nested-block-backend';

type ResolveInput = Parameters<typeof resolveNestedBlockBackend>[0];

const createInput = (overrides: Partial<ResolveInput> = {}): ResolveInput => ({
  stageName: 'implement',
  block: undefined,
  stage: { provider: 'anthropic', backend: 'cli' },
  providers: [
    { provider: 'anthropic', backend: 'cli' },
    { provider: 'openai', backend: 'cli' },
    { provider: 'google', backend: 'standard' },
  ],
  ...overrides,
});

describe('resolveNestedBlockBackend', () => {
  it.each<[string, Partial<ResolveInput>, WfBackendMode | undefined]>([
    ['the block sets its own backend', { block: { provider: 'openai', backend: 'standard' } }, 'standard'],
    ['there is no block', {}, 'cli'],
    ['the block names no provider', { block: { backend: undefined } }, 'cli'],
    ['the block names the stage provider', { block: { provider: 'anthropic' } }, 'cli'],
    ['the stage provider is unset and the block names none', { stage: { backend: 'agent' } }, 'agent'],
    ['the block names another provider whose ai entry has a backend', { block: { provider: 'openai' } }, 'cli'],
    [
      'the block names another provider whose ai entry has no backend',
      { block: { provider: 'openai' }, providers: [{ provider: 'openai' }] },
      'agent',
    ],
    [
      'the block names an agent provider with no ai entry',
      { block: { provider: 'openai' }, providers: [] },
      'agent',
    ],
    ['the block names a provider that cannot run agents', { block: { provider: 'google' }, providers: [] }, 'standard'],
    [
      'the ai entry for a provider that cannot run agents has a backend',
      { block: { provider: 'deepseek' }, providers: [{ provider: 'deepseek', backend: 'cli' }] },
      'cli',
    ],
    [
      'the stage backend is unset and the block names the stage provider',
      { block: { provider: 'anthropic' }, stage: { provider: 'anthropic' } },
      undefined,
    ],
    [
      'the stage is review and the block names another provider with no ai entry',
      { stageName: 'review', block: { provider: 'openai' }, providers: [] },
      'agent',
    ],
  ])('resolves the backend when %s', (_label, overrides, expected) => {
    expect(resolveNestedBlockBackend(createInput(overrides))).toBe(expected);
  });

  it('skips the stage backend when the block names another provider', () => {
    const input = createInput({
      block: { provider: 'openai' },
      stage: { provider: 'anthropic', backend: 'standard' },
      providers: [{ provider: 'openai', backend: 'agent' }],
    });

    expect(resolveNestedBlockBackend(input)).toBe('agent');
  });
});

describe('isStageBackend', () => {
  it.each<[WfBackendMode | undefined, boolean]>([
    ['agent', true],
    ['cli', true],
    ['standard', false],
    [undefined, false],
  ])('returns whether %s is a stage backend', (backend, expected) => {
    expect(isStageBackend(backend)).toBe(expected);
  });
});

describe('isAgentProvider', () => {
  it.each<[WfAiProviderName | undefined, boolean]>([
    ['anthropic', true],
    ['openai', true],
    ['google', false],
    ['deepseek', false],
    [undefined, false],
  ])('returns the agent capability of %s', (provider, expected) => {
    expect(isAgentProvider(provider)).toBe(expected);
  });
});
