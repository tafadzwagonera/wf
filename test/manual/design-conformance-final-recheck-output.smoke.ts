/**
 * Manual smoke test: a screenshot that passed in round 1 is skipped in round 2, rechecked once at the end,
 * and a regression found there is reported
 *
 * Run: nr test:manual design-conformance-final-recheck-output.smoke
 *
 * Scenario: designConformance is enabled with hero.png and card.png. Round 1: hero.png fails, card.png passes.
 * Round 2: only hero.png is checked and passes. The final recheck then finds a nav deviation on card.png.
 *
 * Verify:
 *   1. The run exits 0.
 *   2. stdout shows the skip message and the final-recheck message.
 *   3. The advisory section lists the card.png regression once and not the resolved hero.png deviation.
 *   4. Conformance ran in the order hero, card, hero, card (four calls).
 *   5. Exactly one fix round ran; the regression does not start another.
 *   6. The agent log records the final recheck, and the run file holds one card.png finding.
 *
 * Wire up: compiled CLI via issue:implement; fake claude from the shared design-conformance scenario.
 * Teardown: temp repo, fake CLIs, screenshot dir, temp HOME and stub server removed.
 */

import {
  conformanceInvocations, heroFinding, navFinding, patchScenarioConfig, readAgentLog, readInvocations,
  readNewestRunFile, runImplementAsync, runSmoke, type SmokeContext,
} from './support/design-conformance-scenario';

const model = 'claude-haiku-4-5-20251001';
const conformanceMarker = 'You are given one design screenshot';
const fixRoundMarker = 'Design conformance round';

const countOccurrences = (text: string, needle: string): number => text.split(needle).length - 1;

const verifyOutput = ({ check }: SmokeContext, output: string): void => {
  check(output.includes('skipped 1 of 2 screenshot(s) that already passed'), 'stdout shows the skip message', output.slice(-800));
  check(
    output.includes('final recheck of 1 screenshot(s) that passed in an earlier round'),
    'stdout shows the final-recheck message',
  );
  const advisory = output.slice(output.indexOf('Design conformance (advisory)'));
  check(output.includes('Design conformance (advisory)'), 'output has the advisory section');
  check(countOccurrences(advisory, navFinding.deviation) === 1, 'advisory lists the card.png regression once');
  check(!advisory.includes(heroFinding.deviation), 'advisory does not list the resolved hero.png deviation');
};

const verifyCalls = ({ check, scenario }: SmokeContext): void => {
  const screenshotOrder = conformanceInvocations(scenario, 'claude')
    .map(call => (call.stdin.includes('hero.png') ? 'hero' : 'card'));
  check(
    screenshotOrder.join(',') === 'hero,card,hero,card', 'conformance ran hero, card, hero, then the final card recheck',
    screenshotOrder.join(','),
  );
  const fixRounds = readInvocations(scenario)
    .filter(call => !call.stdin.includes(conformanceMarker) && call.stdin.includes(fixRoundMarker));
  check(fixRounds.length === 1, 'exactly one fix round ran', `got ${fixRounds.length}`);
};

const verifyRecords = ({ check, scenario }: SmokeContext): void => {
  check(readAgentLog(scenario).includes('design-check.final-recheck count=1'), 'agent log records the final recheck');
  const findings = readNewestRunFile(scenario)?.run?.designConformance;
  check(
    Array.isArray(findings) && findings.length === 1 && String(findings[0].screenshot).endsWith('card.png'),
    'run file holds one card.png finding', JSON.stringify(findings),
  );
};

void runSmoke({
  prefix: 'wf-dc-recheck-',
  stage: { designConformance: { enabled: true, backend: 'cli', provider: 'anthropic', model } },
  resolveHeroOnCall: 2,
  verify: async context => {
    patchScenarioConfig(context.scenario, { cardFindingOnCall: 2 });
    const { exitCode, output } = await runImplementAsync(context.scenario, context.stub.baseUrl);
    context.check(exitCode === 0, 'run exits 0', output.slice(-800));
    verifyOutput(context, output);
    verifyCalls(context);
    verifyRecords(context);
  },
}).catch(error => {
  console.error(error);
  process.exit(1);
});
