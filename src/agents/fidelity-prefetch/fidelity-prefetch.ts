import { appendToLogFile } from '../../common/logger/log-file-writer';

export interface FidelityPrefetch<T> {
  start(): Promise<void>;
  take(): Promise<T | undefined>;
}

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type PrefetchOutcome<T> = { status: 'ok'; value: T } | { status: 'failed' };

class FidelityPrefetchImpl<T> implements FidelityPrefetch<T> {
  private stored: { signature: string; promise: Promise<PrefetchOutcome<T>> } | undefined;

  constructor(private deps: {
    getChangeSignature: () => Promise<string>;
    run: () => Promise<T>;
    baselineSignature: string;
  }) {}

  async start(): Promise<void> {
    const signature = await this.getSignatureOrLogFailure();
    if (!signature) return;
    if (signature === this.deps.baselineSignature) {
      appendToLogFile('INFO', 'step-fidelity.prefetch reason=skipped-unchanged', 'step-verification');
      return;
    }
    if (this.stored?.signature === signature) return;
    if (this.stored) {
      appendToLogFile('INFO', 'step-fidelity.prefetch reason=superseded', 'step-verification');
    }
    this.stored = { signature, promise: this.createRunPromise() };
  }

  private async getSignatureOrLogFailure(): Promise<string | null> {
    try {
      return await this.deps.getChangeSignature();
    } catch (error) {
      appendToLogFile('INFO', `step-fidelity.prefetch reason=failed error=${extractErrorMessage(error)}`, 'step-verification');
      this.stored = undefined;
      return null;
    }
  }

  private createRunPromise(): Promise<PrefetchOutcome<T>> {
    return this.deps.run().then(
      value => ({ status: 'ok' as const, value }),
      (e: unknown) => {
        appendToLogFile('INFO', `step-fidelity.prefetch reason=failed error=${extractErrorMessage(e)}`, 'step-verification');
        return { status: 'failed' as const };
      },
    );
  }

  async take(): Promise<T | undefined> {
    if (!this.stored) return undefined;
    const { signature, promise } = this.stored;
    this.stored = undefined;
    if (!(await this.isSignatureCurrent(signature))) return undefined;
    const outcome = await promise;
    if (outcome.status === 'failed') return undefined;
    appendToLogFile('INFO', 'step-fidelity.prefetch reason=used', 'step-verification');
    return outcome.value;
  }

  private async isSignatureCurrent(sig: string): Promise<boolean> {
    try {
      const current = await this.deps.getChangeSignature();
      if (current === sig) return true;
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
  baselineSignature: string;
}): FidelityPrefetch<T> {
  return new FidelityPrefetchImpl(deps);
}
