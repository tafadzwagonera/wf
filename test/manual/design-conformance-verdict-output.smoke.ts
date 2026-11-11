/**
 * Manual smoke test: issue:implement prints a passed/failed verdict per screenshot and logs the same verdicts
 *
 * Run: nr test:manual design-conformance-verdict-output.smoke
 *
 * Scenario: designConformance is enabled with three screenshots. The fake claude reports the hero.png deviation,
 * nothing for card.png, and a non-JSON reply for errors.png.
 *
 * Verify:
 *   1. The run exits 0.
 *   2. stdout shows `passed card.png` and `failed hero.png (1 deviation(s))`.
 *   3. The hero.png deviation is listed under its verdict.
 *   4. The agent log holds the passed, failed and deviation lines.
 *   5. errors.png prints the check-failed warning and is never reported as passed.
 *
 * Wire up: compiled CLI via issue:implement; fake claude from the shared design-conformance scenario.
 * Teardown: temp repo, fake CLIs, screenshot dir, temp HOME (with its logs) and stub server removed.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  heroFinding, patchScenarioConfig, readAgentLog, runImplementAsync, runSmoke, setPlanScreenshots,
  type SmokeContext,
} from './support/design-conformance-scenario';

const model = 'claude-haiku-4-5-20251001';

const addErrorsScreenshot = ({ scenario }: SmokeContext): void => {
  const errorsPath = path.join(scenario.screenshotDir, 'errors.png');
  fs.writeFileSync(errorsPath, Buffer.from('errors-image-bytes'));
  setPlanScreenshots(scenario, [scenario.screenshots.hero, scenario.screenshots.card, errorsPath]);
  patchScenarioConfig(scenario, { invalidReplyScreenshot: 'errors.png' });
};

const verifyTerminal = ({ check }: SmokeContext, output: string): void => {
  check(output.includes('passed card.png'), 'stdout shows card.png as passed', output.slice(-800));
  check(output.includes('failed hero.png (1 deviation(s))'), 'stdout shows hero.png as failed with its count');
  check(
    output.includes(`${heroFinding.area}: ${heroFinding.deviation}`),
    'stdout lists the hero.png deviation under its verdict',
  );
  check(output.includes('check failed for') && output.includes('errors.png'), 'errors.png prints the check-failed warning');
  check(!output.includes('passed errors.png'), 'errors.png is not shown as passed in stdout');
};

const verifyLog = ({ check, scenario }: SmokeContext): void => {
  const log = readAgentLog(scenario);
  check(log.includes('[design-check] verdict=passed screenshot=card.png'), 'log records card.png as passed', log.slice(-600));
  check(log.includes('[design-check] verdict=failed screenshot=hero.png deviations=1'), 'log records hero.png as failed');
  check(
    log.includes(`[design-check] deviation screenshot=hero.png area=${heroFinding.area} detail=${heroFinding.deviation}`),
    'log records the hero.png deviation',
  );
  check(!log.includes('verdict=passed screenshot=errors.png'), 'log never records errors.png as passed');
};

void runSmoke({
  prefix: 'wf-dc-verdict-',
  stage: { designConformance: { enabled: true, backend: 'cli', provider: 'anthropic', model } },
  verify: async context => {
    addErrorsScreenshot(context);
    const { exitCode, output } = await runImplementAsync(context.scenario, context.stub.baseUrl);
    context.check(exitCode === 0, 'run exits 0', output.slice(-800));
    verifyTerminal(context, output);
    verifyLog(context);
  },
}).catch(error => {
  console.error(error);
  process.exit(1);
});
