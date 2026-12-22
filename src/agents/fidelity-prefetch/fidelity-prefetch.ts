import { appendToLogFile } from '../../common/logger/log-file-writer';

export interface FidelityPrefetch<T> {
  start(): Promise<void>;
  take(): Promise<T | undefined>;
}

function extractErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type PrefetchOutcome<T> = { status: 'ok'; value: T } | { status: 'failed' };

type PrefetchSlot<T> = { status: 'empty' }
  | { status: 'pending'; signature: string; promise: Promise<PrefetchOutcome<T>> }
  | { status: 'taken' };

class FidelityPrefetchImpl<T> implements FidelityPrefetch<T> {
  private slot: PrefetchSlot<T> = { status: 'empty' };
  private pendingStart: Promise<void> | undefined;

  constructor(private deps: {
    getChangeSignature: () => Promise<string>;
    run: () => Promise<T>;
    baselineSignature: string;
  }) {}

  async start(): Promise<void> {
    this.pendingStart = this.pendingStart
      ? this.pendingStart.catch(() => undefined).then(() => this.launch())
      : this.launch();
    return this.pendingStart;
  }

  private async launch(): Promise<void> {
    appendToLogFile('INFO', 'step-fidelity.prefetch reason=start-requested', 'step-verification');
    const signature = await this.getSignatureOrLogFailure();
    if (!signature) return;
    if (signature === this.deps.baselineSignature) {
      appendToLogFile('INFO', 'step-fidelity.prefetch reason=skipped-unchanged', 'step-verification');
      return;
    }
    if (this.slot.status === 'pending' && this.slot.signature === signature) return;
    if (this.slot.status === 'pending') {
      appendToLogFile('INFO', 'step-fidelity.prefetch reason=superseded', 'step-verification');
    }
    this.slot = { status: 'pending', signature, promise: this.createRunPromise() };
    appendToLogFile('INFO', 'step-fidelity.prefetch reason=started', 'step-verification');
  }

  private async getSignatureOrLogFailure(): Promise<string | null> {
    try {
      return await this.deps.getChangeSignature();
    } catch (error) {
      appendToLogFile('INFO', `step-fidelity.prefetch reason=failed error=${extractErrorMessage(error)}`, 'step-verification');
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
    await this.pendingStart?.catch(() => undefined);
    this.pendingStart = undefined;
    if (this.slot.status !== 'pending') return this.logNothingToTake(this.slot.status);
    const { signature, promise } = this.slot;
    this.slot = { status: 'taken' };
    if (!(await this.isSignatureCurrent(signature))) return undefined;
    const outcome = await promise;
    if (outcome.status === 'failed') return undefined;
    appendToLogFile('INFO', 'step-fidelity.prefetch reason=used', 'step-verification');
    return outcome.value;
  }

  private logNothingToTake(status: 'empty' | 'taken'): undefined {
    const message = status === 'taken'
      ? 'step-fidelity.prefetch reason=already-taken'
      : 'step-fidelity.prefetch reason=unavailable';
    appendToLogFile('INFO', message, 'step-verification');
    return undefined;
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
