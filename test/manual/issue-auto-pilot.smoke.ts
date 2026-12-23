/**
 * Manual Test: issue --auto-pilot smoke test
 *
 * Run: nr test:manual issue-auto-pilot.smoke
 *
 * Verifies:
 *   1. The `issue` entry in docs/commands-help.catalog.json lists `--auto-pilot`.
 *   2. Without the flag, resolveAutopilot returns { enabled: false } even when config is present.
 *   3. With the flag and no config, resolveAutopilot returns the built-in defaults.
 *   4. selectProviderSession with forcedChoice 'new' never prompts.
 *   5. With the flag and no config, reviewResolution is 'model' and maxResolutionRounds is 3.
 *   6. The `issue` catalog --auto-pilot description mentions review-resolution prompts.
 *   7. reviewResolutionDecisionSchema requires a reason unless the choice is exit.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveAutopilot } from '../../src/autopilot/resolve-autopilot';
import { reviewResolutionDecisionSchema } from '../../src/common/types/review.schema';
import { selectProviderSession } from '../../src/common/utils/provider-session-prompt';
import type { PromptService } from '../../src/common/presentation/prompt.service';
import { colors } from './support/colors';
import { createReporter } from './support/reporter';

const catalogPath = path.join(__dirname, '..', '..', 'docs', 'commands-help.catalog.json');

const { counts, pass, fail } = createReporter();

const throwingPromptService = {
  select: () => { throw new Error('select must not be called'); },
  input: () => { throw new Error('input must not be called'); },
} as unknown as PromptService;

const testCandidate = {
  stage: 'plan' as const, provider: 'anthropic' as const, backend: 'cli' as const,
  providerSessionId: 'session-123', recordedAt: '2026-09-28T10:00:00.000Z',
};

const testFingerprint = { provider: 'anthropic' as const, backend: 'cli' as const };

function runTest1(): void {
  console.log(colors.bold('Test 1: help catalog lists --auto-pilot for issue'));
  try {
    const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    const flags: string[] = catalog.issue.options.map((option: { flags: string }) => option.flags);
    if (flags.includes('--auto-pilot')) pass('issue help catalog entry lists --auto-pilot');
    else fail(`issue help catalog entry is missing --auto-pilot: ${flags.join(', ')}`);
  } catch (error: any) {
    fail(`Catalog check failed: ${error.message}`);
  }
}

function runTest2(): void {
  console.log(colors.bold('Test 2: autopilot stays disabled without the flag'));
  try {
    const result = resolveAutopilot({ flag: false, config: { pullBranch: true } });
    if (JSON.stringify(result) === JSON.stringify({ enabled: false })) pass('flag=false resolves to { enabled: false }');
    else fail(`Unexpected result: ${JSON.stringify(result)}`);
  } catch (error: any) {
    fail(`resolveAutopilot failed: ${error.message}`);
  }
}

function runTest3(): void {
  console.log(colors.bold('Test 3: autopilot defaults apply with the flag'));
  try {
    const result = resolveAutopilot({ flag: true });
    const matches = result.enabled
      && result.config.planChat === 'exit'
      && result.config.pullBranch === false
      && result.config.implementSession === 'new'
      && result.config.reviewSession === 'new';
    if (matches) pass('flag=true resolves to exit/no-pull/new/new defaults');
    else fail(`Unexpected result: ${JSON.stringify(result)}`);
  } catch (error: any) {
    fail(`resolveAutopilot failed: ${error.message}`);
  }
}

async function runTest4(): Promise<void> {
  console.log(colors.bold('Test 4: forcedChoice new skips the session prompt'));
  try {
    const selection = await selectProviderSession({
      forcedChoice: 'new', interactive: true, candidate: testCandidate,
      fingerprint: testFingerprint, promptService: throwingPromptService,
    });
    if (selection.kind === 'new') pass('forcedChoice new returns { kind: "new" } without prompting');
    else fail(`Unexpected selection: ${JSON.stringify(selection)}`);
  } catch (error: any) {
    fail(`selectProviderSession failed: ${error.message}`);
  }
}

function runTest5(): void {
  console.log(colors.bold('Test 5: review-resolution autopilot defaults apply with the flag'));
  try {
    const result = resolveAutopilot({ flag: true });
    if (result.enabled && result.config.reviewResolution === 'model' && result.config.maxResolutionRounds === 3) {
      pass('flag=true resolves to reviewResolution model and 3 resolution rounds');
    } else fail(`Unexpected result: ${JSON.stringify(result)}`);
  } catch (error: any) {
    fail(`resolveAutopilot failed: ${error.message}`);
  }
}

function runTest6(): void {
  console.log(colors.bold('Test 6: help catalog describes review-resolution prompts for --auto-pilot'));
  try {
    const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    const option = catalog.issue.options.find((entry: { flags: string }) => entry.flags === '--auto-pilot');
    if (option?.description.includes('review-resolution')) pass('--auto-pilot description mentions review-resolution');
    else fail(`--auto-pilot description is missing review-resolution: ${option?.description}`);
  } catch (error: any) {
    fail(`Catalog check failed: ${error.message}`);
  }
}

function runTest7(): void {
  console.log(colors.bold('Test 7: resolution decision requires a reason unless the choice is exit'));
  try {
    const withoutReason = reviewResolutionDecisionSchema.safeParse({ choice: 'resolve-all' });
    const blankReason = reviewResolutionDecisionSchema.safeParse({ choice: 'resolve-all', reason: '' });
    const exit = reviewResolutionDecisionSchema.safeParse({ choice: 'exit' });
    if (!withoutReason.success && !blankReason.success && exit.success) {
      pass('resolve-all without or with a blank reason fails and exit passes');
    } else {
      fail(`Unexpected parse results: none=${withoutReason.success} blank=${blankReason.success} exit=${exit.success}`);
    }
  } catch (error: any) {
    fail(`reviewResolutionDecisionSchema failed: ${error.message}`);
  }
}

async function main(): Promise<void> {
  console.log(colors.bold(colors.cyan('\n🧪 issue --auto-pilot smoke test\n')));

  for (const runTest of [runTest1, runTest2, runTest3]) runTest();
  await runTest4();
  for (const runTest of [runTest5, runTest6, runTest7]) runTest();

  console.log(colors.bold('\nSummary'));
  console.log(`  Passed: ${counts.passed}`);
  console.log(`  Failed: ${counts.failed}`);

  if (counts.failed > 0) {
    process.exit(1);
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
