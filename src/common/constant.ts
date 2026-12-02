export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-5' as const;
export const DEFAULT_ANTHROPIC_MECHANICAL_MODEL = 'claude-haiku-4-5-20251001' as const;
export const DEFAULT_OPENAI_MODEL = 'gpt-5.6-terra' as const;
export const DEFAULT_OPENAI_MECHANICAL_MODEL = 'gpt-5.6-luna' as const;
export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-pro' as const;
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-reasoner' as const;

export const REVIEW_RISK_EXPOSURE = 'a real user of the live system encounters the issue, '
  + 'given how often the triggering input or state occurs in production, how many users reach it, '
  + 'and whether guards, gating or config make it rare or unreachable';

export const MAX_UI_PROBE_SCENARIOS = 5;
export const MAX_UI_PROBE_STEPS = 20;
export const UI_PROBE_SCENARIO_TIMEOUT_MS = 60_000;
export const UI_PROBE_DRIVER_TIMEOUT_GRACE_MS = 15_000;
export const DEV_SERVER_READY_TIMEOUT_MS = 60_000;
export const DEV_SERVER_STOP_GRACE_MS = 5_000;
export const UI_EVIDENCE_DIR_SUFFIX = '-evidence';
export const UI_SERVE_DEFAULT_PORT = 47193;
