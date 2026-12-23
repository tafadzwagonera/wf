import { wfDelegationModeSchema } from './config.schema';
import { resolveDelegationMode } from './investigation.types';

describe('resolveDelegationMode', () => {
  it.each([
    ['undefined config', undefined, 'model'],
    ['empty config', {}, 'model'],
    ['explicit model', { delegation: 'model' as const }, 'model'],
    ['explicit code', { delegation: 'code' as const }, 'code'],
  ])('resolves %s', (_label, stageConfig, expected) => {
    expect(resolveDelegationMode(stageConfig)).toBe(expected);
  });

  it.each(wfDelegationModeSchema.options)('resolves configured %s to itself', mode => {
    expect(resolveDelegationMode({ delegation: mode })).toBe(mode);
  });
});
