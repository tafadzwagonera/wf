interface ReplacedEnv {
  restore: () => void;
}

let originalEnv: NodeJS.ProcessEnv | undefined;
let replacedEnv: ReplacedEnv | undefined;

const replaceEnv = (nextEnv: NodeJS.ProcessEnv): void => {
  if (typeof jest === 'undefined') {
    process.env = nextEnv;
    return;
  }

  replacedEnv = jest.replaceProperty(process, 'env', nextEnv);
};

/**
 * Replaces `process.env` for a test with the provided overrides.
 *
 * Uses `jest.replaceProperty` under Jest and plain assignment under ts-node (manual smoke tests),
 * so it must never register hooks. Repeated calls accumulate overrides;
 * `restoreEnv` always returns to the environment seen by the first call.
 *
 * @param overrides - Environment values to add, update, or remove (`undefined` removes).
 */
export const withEnv = (overrides: Record<string, string | undefined>): void => {
  const nextEnv = { ...process.env };

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete nextEnv[key];
      continue;
    }

    nextEnv[key] = value;
  }

  originalEnv ??= process.env;
  replaceEnv(nextEnv);
};

/** Restores `process.env` after `withEnv()` usage. Safe to call unconditionally. */
export const restoreEnv = (): void => {
  if (replacedEnv) replacedEnv.restore();
  else if (originalEnv !== undefined) process.env = originalEnv;

  replacedEnv = undefined;
  originalEnv = undefined;
};
