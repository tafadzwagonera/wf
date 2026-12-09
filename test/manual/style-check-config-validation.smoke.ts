/**
 * Manual smoke test: invalid stages.implement.styleCheck values fail loudly at config load, before any agent runs
 *
 * Run: nr test:manual style-check-config-validation.smoke
 *
 * Scenario: `node dist/main.js issue:implement <plan> --silent --no-branch --skip-install` with wf.config.js
 * variants. A non-boolean enabled, an unknown key, a zero or fractional maxFunctionLines must each stop with
 * "Invalid wf config", name the bad field and spawn no agent. A valid block must load.
 *
 * Config under test:
 *   styleCheck: { enabled: 'yes' }                       -> names enabled
 *   styleCheck: { enabled: true, maxLines: 40 }          -> names maxLines
 *   styleCheck: { maxFunctionLines: 0 }                  -> names maxFunctionLines
 *   styleCheck: { maxFunctionLines: 12.5 }               -> names maxFunctionLines
 *   styleCheck: { enabled: true, maxFunctionLines: 60 }  -> valid
 *
 * Verify:
 *   1. Each invalid variant exits 1 and its output contains "Invalid wf config", "styleCheck" and the field name.
 *   2. Each invalid variant spawns the fake claude 0 times.
 *   3. The valid variant does not print "Invalid wf config" and spawns the fake claude.
 *
 * Wire up: temp git repo plus fake `claude` on PATH (support/implement-cli-harness.ts); the valid variant changes
 * no source file, so the style check skips without a download. Requires `yarn build`.
 * Teardown: each variant's temp root is removed.
 */
import { colors } from './support/colors';
import {
  cleanupHarness, countSpawns, runImplement, setupImplementHarness, type RunResult,
} from './support/implement-cli-harness';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const check = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const invalidVariants = [
  { name: 'non-boolean enabled', styleCheck: { enabled: 'yes' }, field: 'enabled' },
  { name: 'unknown key', styleCheck: { enabled: true, maxLines: 40 }, field: 'maxLines' },
  { name: 'zero maxFunctionLines', styleCheck: { maxFunctionLines: 0 }, field: 'maxFunctionLines' },
  { name: 'fractional maxFunctionLines', styleCheck: { maxFunctionLines: 12.5 }, field: 'maxFunctionLines' },
];

const checkInvalidRun = (
  variant: (typeof invalidVariants)[number], { exitCode, output }: RunResult, spawns: number,
): void => {
  check(`${variant.name}: exits 1`, exitCode === 1, `exit=${exitCode}`);
  check(`${variant.name}: reports an invalid config`, output.includes('Invalid wf config'), output.slice(-600));
  check(
    `${variant.name}: names styleCheck and ${variant.field}`,
    output.includes('styleCheck') && output.includes(variant.field),
    output.slice(-600),
  );
  check(`${variant.name}: spawns no agent`, spawns === 0, `spawns=${spawns}`);
};

const runInvalidVariant = (variant: (typeof invalidVariants)[number]): void => {
  const harness = setupImplementHarness('wf-style-config-', 'noop', ['src/a.ts'], { styleCheck: variant.styleCheck });
  try {
    checkInvalidRun(variant, runImplement(harness, 60_000, { WF_HOME: undefined }), countSpawns(harness));
  } finally {
    cleanupHarness(harness);
  }
};

const runValidVariant = (): void => {
  const harness = setupImplementHarness('wf-style-config-', 'noop', ['src/a.ts'], {
    styleCheck: { enabled: true, maxFunctionLines: 60 },
  });
  try {
    const { output } = runImplement(harness, 120_000, { WF_HOME: undefined });
    check('valid block: no invalid config error', !output.includes('Invalid wf config'), output.slice(-600));
    check('valid block: the agent runs', countSpawns(harness) > 0, `spawns=${countSpawns(harness)}`);
  } finally {
    cleanupHarness(harness);
  }
};

async function main(): Promise<void> {
  console.log(colors.bold('\n issue:implement: stages.implement.styleCheck is validated at config load\n'));
  for (const variant of invalidVariants) runInvalidVariant(variant);
  runValidVariant();
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
