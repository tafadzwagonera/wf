import * as fs from 'node:fs';
import * as path from 'node:path';
import { cleanupHarness, setupImplementHarness, type ImplementHarness } from './implement-cli-harness';
import {
  runWfCliAgainstStub, startOpenAiResponsesStub, stopOpenAiResponsesStub, type ScriptedOutput, type StubCliRun,
} from './openai-responses-stub-harness';

export type StageLimits = { wallClockMs: number; inactivityMs: number };

const stageFlags = ['--silent', '--no-branch', '--skip-install'];

const buildImplementLimitsConfig = ({ wallClockMs, inactivityMs }: StageLimits): string => [
  'module.exports = {',
  "  ai: [{ provider: 'openai', model: 'gpt-5.6-luna', default: true, apiKey: 'test-key' }],",
  '  stages: {',
  "    implement: { provider: 'openai', backend: 'agent', model: 'gpt-5.6-luna',",
  `      wallClockMs: ${wallClockMs}, inactivityMs: ${inactivityMs} },`,
  '  },',
  '};',
  '',
].join('\n');

export type StageLimitsRun = StubCliRun & { requestCount: number; elapsedInMs: number };

export const runImplementAgainstStub = async (
  harness: ImplementHarness, script: ScriptedOutput[], limits: StageLimits, timeoutInMs: number,
): Promise<StageLimitsRun> => {
  fs.writeFileSync(path.join(harness.repoDir, 'wf.config.js'), buildImplementLimitsConfig(limits), 'utf-8');
  const stub = await startOpenAiResponsesStub(script);
  const startedAt = Date.now();
  try {
    const args = ['issue', harness.planPath, '--from', 'implement', '--to', 'implement', ...stageFlags];
    const run = await runWfCliAgainstStub(harness, stub, args, timeoutInMs);
    return { ...run, requestCount: stub.requests().length, elapsedInMs: Date.now() - startedAt };
  } finally {
    stub.server.closeAllConnections();
    await stopOpenAiResponsesStub(stub);
  }
};

export const withImplementHarness = async (
  prefix: string, scenario: (harness: ImplementHarness) => Promise<void>,
): Promise<void> => {
  const harness = setupImplementHarness(prefix, 'noop', ['src/a.ts']);
  try {
    await scenario(harness);
  } finally {
    cleanupHarness(harness);
  }
};
