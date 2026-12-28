export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-5' as const;
export const DEFAULT_ANTHROPIC_MECHANICAL_MODEL = 'claude-haiku-4-5-20251001' as const;
export const DEFAULT_OPENAI_MODEL = 'gpt-5.6-terra' as const;
export const DEFAULT_OPENAI_MECHANICAL_MODEL = 'gpt-5.6-luna' as const;
export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-pro' as const;
export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-reasoner' as const;
export const MAX_PLAN_WRITE_TARGETS = 15;
export const MAX_PLAN_TOTAL_WRITE_TARGETS = 45;
export const AGENT_CONFIG_DIRS = ['.claude', '.codex', '.gemini'] as const;
export const ASSESSOR_TURN_TIMEOUTS = {
  wallClockMs: 15 * 60 * 1000,
  inactivityMs: 2 * 60 * 1000,
} as const;

export const REVIEW_RISK_EXPOSURE = `a real user of the live system encounters the issue, \
given how often the triggering input or state occurs in production, how many users reach it, \
and whether guards, gating or config make it rare or unreachable`;

/**
 * Regex that matches wf tooling paths, which wf never stages and never style-checks:
 * - `.wf/` or `.wf\` prefix — runtime state/log artifacts
 * - `wf.config.{js,mjs,ts,mts,yaml,yml}` — tooling config files
 * - `verification.policy.json` — wf verification policy config
 * - `dist/` or `dist\` prefix — compiled build output
 * - `.gitignore` — git ignore rules are managed by the repo owner, not wf
 *
 * Uses `[/\\]` so it handles both POSIX and Windows path separators.
 */
export const WF_TOOLING_PATH_PATTERN
  = /^\.wf[/\\]|^wf\.config\.(js|mjs|ts|mts|yaml|yml)$|^verification\.policy\.json$|^dist[/\\]|^\.gitignore$/;

export const ASSESSMENT_EXHAUSTED_PREFIX = 'Assessment exhausted';
