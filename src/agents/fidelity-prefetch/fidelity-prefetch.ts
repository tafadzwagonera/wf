import { appendToLogFile } from '../../common/logger/log-file-writer';

export interface FidelityPrefetch<T> {
  start(): Promise<void>;
  take(): Promise<T | undefined>;
}

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class FidelityPrefetchImpl<T> implements FidelityPrefetch<T> {
  private stored: { signature: string; promise: Promise<T | undefined> } | undefined;

  constructor(private deps: { getChangeSignature: () => Promise<string>; run: () => Promise<T> }) {}

  async start(): Promise<void> {
    let signature: string;
    try {
      signature = await this.deps.getChangeSignature();
    } catch (error) {
      appendToLogFile('INFO', `step-fidelity.prefetch reason=failed error=${extractErrorMessage(error)}`, 'step-verification');
      return;
    }
    this.stored = { signature, promise: this.createRunPromise() };
  }

  private createRunPromise(): Promise<T | undefined> {
    return this.deps.run().catch((e: unknown) => {
      appendToLogFile('INFO', `step-fidelity.prefetch reason=failed error=${extractErrorMessage(e)}`, 'step-verification');
      return undefined;
    });
  }

  async take(): Promise<T | undefined> {
    if (!this.stored) return undefined;
    const { signature, promise } = this.stored;
    this.stored = undefined;
    const result = await promise;
    const sig = await this.verifySignatureOrReturnUndefined(signature);
    return sig ? result : undefined;
  }

  private async verifySignatureOrReturnUndefined(sig: string): Promise<boolean> {
    try {
      const current = await this.deps.getChangeSignature();
      if (current === sig) {
        appendToLogFile('INFO', 'step-fidelity.prefetch reason=used', 'step-verification');
        return true;
      }
      appendToLogFile('INFO', 'step-fidelity.prefetch reason=discarded-signature-changed', 'step-verification');
      return false;
    } catch (error) {
      appendToLogFile('INFO', `step-fidelity.prefetch reason=failed error=${extractErrorMessage(error)}`, 'step-verification');
      return false;
    }
  }
}

export function createFidelityPrefetch<T>(deps: {
  getChangeSignature: () => Promise<string>;
  run: () => Promise<T>;
}): FidelityPrefetch<T> {
  return new FidelityPrefetchImpl(deps);
}
