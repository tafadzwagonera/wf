import { ValidationError } from '../common/utils/errors';
import { autopilotConfigSchema } from '../common/types/autopilot.schema';
import { resolveAutopilot } from './resolve-autopilot';

const defaultConfig = {
  planChat: 'exit',
  pullBranch: false,
  implementSession: 'new',
  reviewSession: 'new',
  reviewResolution: 'model',
  maxResolutionRounds: 3,
};

describe('resolving auto-pilot', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stays disabled when the flag is off, even with config', () => {
    expect(resolveAutopilot({ flag: false, config: { reviewSession: 'latest' } })).toEqual({ enabled: false });
  });

  it('enables with every default when the flag is on and config is absent', () => {
    expect(resolveAutopilot({ flag: true })).toEqual({ enabled: true, config: defaultConfig });
  });

  it('overrides only the configured fields', () => {
    expect(resolveAutopilot({ flag: true, config: { reviewSession: 'latest', maxResolutionRounds: 5 } })).toEqual({
      enabled: true,
      config: { ...defaultConfig, reviewSession: 'latest', maxResolutionRounds: 5 },
    });
  });

  it('rejects unknown config keys', () => {
    expect(autopilotConfigSchema.safeParse({ bogus: true }).success).toBe(false);
  });

  it('rejects a non-positive resolution round count', () => {
    expect(autopilotConfigSchema.safeParse({ maxResolutionRounds: 0 }).success).toBe(false);
  });

  it('throws a ValidationError naming the field when the round count is not positive', () => {
    const run = () => resolveAutopilot({ flag: true, config: { maxResolutionRounds: 0 } });
    expect(run).toThrow(ValidationError);
    expect(run).toThrow(/autopilot\.maxResolutionRounds/);
    expect(run).toThrow(/^Invalid wf config: validation failed for: autopilot\.maxResolutionRounds$/);
  });

  it('throws a ValidationError naming an unknown key', () => {
    const run = () => resolveAutopilot({ flag: true, config: JSON.parse('{"bogus":true}') });
    expect(run).toThrow(ValidationError);
    expect(run).toThrow(/autopilot\.bogus/);
  });

  it('skips validation when the flag is off', () => {
    expect(resolveAutopilot({ flag: false, config: { maxResolutionRounds: 0 } })).toEqual({ enabled: false });
  });

  it('returns deep-equal results for the same input', () => {
    const options = { flag: true, config: { pullBranch: true } };
    expect(resolveAutopilot(options)).toEqual(resolveAutopilot(options));
  });
});
