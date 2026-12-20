import { appendToLogFile } from '../../../../common/logger/log-file-writer';
import { getEnforcedFailures } from '../verification-report';
import type { VerificationOutcome } from '../../../../common/types/agent.schema';

interface GreenPass {
  signature: string;
  scriptIds: readonly string[];
  outcomes: VerificationOutcome[];
}

export interface VerificationSkipCache {
  tryReuse(args: {
    repoDir: string;
    scriptIds: readonly string[];
  }): Promise<VerificationOutcome[] | undefined>;
  remember(args: {
    repoDir: string;
    scriptIds: readonly string[];
    outcomes: VerificationOutcome[];
  }): Promise<void>;
  lastGreenSignature(repoDir: string): string | undefined;
}

const isGreen = (outcomes: VerificationOutcome[]): boolean => {
  const enforcedFailures = getEnforcedFailures(outcomes);
  if (enforcedFailures.length > 0) return false;
  const enforcedSkipped = outcomes.filter(o => o.policy === 'enforced' && o.status === 'skipped');
  return enforcedSkipped.length === 0;
};

const readSignature = async (getChangeSignature: () => Promise<string>): Promise<string | undefined> => {
  try {
    return await getChangeSignature();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendToLogFile('WARN', `verification.skip-cache.signature-unavailable error=${message}`, 'verification');
    return undefined;
  }
};

const tryReuseImpl = async (
  greenPasses: Map<string, GreenPass>,
  repoDir: string,
  scriptIds: readonly string[],
  getChangeSignature: () => Promise<string>,
): Promise<VerificationOutcome[] | undefined> => {
  const stored = greenPasses.get(repoDir);
  if (!stored) return undefined;
  if (stored.scriptIds.length !== scriptIds.length) return undefined;
  if (!stored.scriptIds.every((id, i) => id === scriptIds[i])) return undefined;
  const currentSignature = await readSignature(getChangeSignature);
  if (currentSignature === undefined) return undefined;
  return currentSignature === stored.signature ? stored.outcomes : undefined;
};

const rememberImpl = async (
  greenPasses: Map<string, GreenPass>,
  repoDir: string,
  scriptIds: readonly string[],
  outcomes: VerificationOutcome[],
  getChangeSignature: () => Promise<string>,
): Promise<void> => {
  if (!isGreen(outcomes)) {
    greenPasses.delete(repoDir);
    return;
  }
  const signature = await readSignature(getChangeSignature);
  if (signature === undefined) return;
  greenPasses.set(repoDir, { signature, scriptIds, outcomes });
};

const createCache = (
  greenPasses: Map<string, GreenPass>,
  getChangeSignature: () => Promise<string>,
): VerificationSkipCache => ({
  tryReuse: ({ repoDir, scriptIds }) => tryReuseImpl(greenPasses, repoDir, scriptIds, getChangeSignature),
  remember: ({ repoDir, scriptIds, outcomes }) =>
    rememberImpl(greenPasses, repoDir, scriptIds, outcomes, getChangeSignature),
  lastGreenSignature: repoDir => greenPasses.get(repoDir)?.signature,
});

export const createVerificationSkipCache = (options: {
  getChangeSignature: () => Promise<string>;
}): VerificationSkipCache => createCache(new Map(), options.getChangeSignature);
