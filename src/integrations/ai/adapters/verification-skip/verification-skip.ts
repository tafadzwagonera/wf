import { appendToLogFile } from '../../../../common/logger/log-file-writer';
import { getEnforcedFailures, hasInterruptedOutcome } from '../verification-report';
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
}

const isGreen = (outcomes: VerificationOutcome[]): boolean => {
  if (hasInterruptedOutcome(outcomes)) return false;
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

const sameScriptIds = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id, i) => id === b[i]);

const logMiss = (reason: string): undefined => {
  appendToLogFile('DEBUG', `verification.skip-cache.miss reason=${reason}`, 'verification');
  return undefined;
};

const tryReuseImpl = async (
  greenPasses: Map<string, GreenPass>,
  repoDir: string,
  scriptIds: readonly string[],
  getChangeSignature: () => Promise<string>,
): Promise<VerificationOutcome[] | undefined> => {
  const stored = greenPasses.get(repoDir);
  if (!stored) return logMiss('no-green-pass');
  if (!sameScriptIds(stored.scriptIds, scriptIds)) return logMiss('script-ids-differ');
  const currentSignature = await readSignature(getChangeSignature);
  if (currentSignature === undefined) return logMiss('signature-unavailable');
  return currentSignature === stored.signature ? stored.outcomes : logMiss('signature-changed');
};

const forgetNonGreenPass = (greenPasses: Map<string, GreenPass>, repoDir: string): void => {
  greenPasses.delete(repoDir);
  appendToLogFile('DEBUG', 'verification.skip-cache.not-remembered reason=pass-not-green', 'verification');
};

const rememberImpl = async (
  greenPasses: Map<string, GreenPass>,
  repoDir: string,
  scriptIds: readonly string[],
  outcomes: VerificationOutcome[],
  getChangeSignature: () => Promise<string>,
): Promise<void> => {
  if (!isGreen(outcomes)) {
    forgetNonGreenPass(greenPasses, repoDir);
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
});

export const createVerificationSkipCache = (options: {
  getChangeSignature: () => Promise<string>;
}): VerificationSkipCache => createCache(new Map(), options.getChangeSignature);
