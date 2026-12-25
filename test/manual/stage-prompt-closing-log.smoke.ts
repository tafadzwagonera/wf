/**
 * Manual smoke test: concurrent stage prompts each print an opening and a closing llm.adapter line
 * sharing one call id, and a failed stage prompt closes with a status=failed warning.
 *
 * Run: nr test:manual stage-prompt-closing-log.smoke
 *
 * Drives a real StageAgentService whose private dispatchToBackend is monkey-patched (no network).
 */
import { colors } from './support/colors';
import { StageAgentService } from '../../src/integrations/ai/stage-agent.service';
import { postProcessCodeReview } from '../../src/review';
import type { ConfigService } from '@nestjs/config';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const stripAnsi = (s: string): string =>
  // eslint-disable-next-line no-control-regex
  s.replaceAll(/\x1b\[[0-9;]*m/g, '');

const buildConfigService = (values: Record<string, unknown>): ConfigService =>
  ({
    get: (key: string, defaultValue?: unknown) => (key in values ? values[key] : defaultValue),
  }) as unknown as ConfigService;

const captureConsoleLogs = async (fn: () => Promise<void>): Promise<string[]> => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => lines.push(stripAnsi(String(args[0])));
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines;
};

const check = (name: string, ok: boolean, detail: string): void => {
  if (ok) pass(name);
  else fail(name, detail);
};

const delayInMs = 50;

const patchDispatchToBackend = (service: StageAgentService): void => {
  (service as unknown as Record<string, unknown>)['dispatchToBackend'] = async (params: { prompt: string }) => {
    await new Promise(resolve => setTimeout(resolve, delayInMs));
    if (params.prompt === 'fail') throw new Error('smoke boom');
    return { content: 'ok', costUsd: 0.01 };
  };
};

const collectCallLines = (lines: string[]): Map<string, string[]> =>
  lines
    .filter(line => line.startsWith('ℹ llm.adapter call=') || line.startsWith('⚠ llm.adapter call='))
    .reduce((byId, line) => {
      const id = /call=(\d+) /.exec(line)?.[1] ?? 'unknown';
      return byId.set(id, [...(byId.get(id) ?? []), line]);
    }, new Map<string, string[]>());

const checkPairing = (byId: Map<string, string[]>, detail: string): void => {
  for (const [id, idLines] of byId) {
    const opening = idLines.filter(line => !line.includes('status=')).length;
    const closing = idLines.filter(line => line.includes('status=')).length;
    check(`call=${id}: one opening and one closing`, opening === 1 && closing === 1, detail);
  }
};

const checkClosings = (byId: Map<string, string[]>, failedId: string | undefined, detail: string): void => {
  for (const [id, idLines] of byId) {
    const closing = idLines.find(line => line.includes('status=')) ?? '';
    if (id === failedId) {
      check(
        `call=${id}: failed closing on a warning line`,
        closing.startsWith('⚠ ') && closing.endsWith('status=failed error=smoke boom'),
        detail
      );
    } else {
      check(`call=${id}: ok closing with cost`, closing.endsWith('status=ok cost=$0.0100'), detail);
    }
  }
};

const setupStageAgentService = (): StageAgentService => {
  const config = buildConfigService({
    'ai.provider': 'openai', 'ai.model': 'gpt-5.4-mini', 'stages.generate.backend': 'cli',
  });
  const service = new StageAgentService(config, postProcessCodeReview);
  patchDispatchToBackend(service);
  return service;
};

const captureStagePromptRun = async (): Promise<{ lines: string[]; caught: unknown }> => {
  const service = setupStageAgentService();
  let caught: unknown;
  const lines = await captureConsoleLogs(async () => {
    await Promise.all([service.generateFromPrompt('one'), service.generateFromPrompt('two')]);
    try {
      await service.generateFromPrompt('fail');
    } catch (error) {
      caught = error;
    }
  });
  return { lines, caught };
};

const runStagePrompts = async (): Promise<void> => {
  const { lines, caught } = await captureStagePromptRun();
  const byId = collectCallLines(lines);
  const detail = lines.join(' | ') || '(none)';
  const failedId = [...byId].find(([, idLines]) => idLines.some(line => line.includes('status=failed')))?.[0];
  check('3 distinct call ids', byId.size === 3, detail);
  checkPairing(byId, detail);
  check('one id closes with status=failed', failedId !== undefined, detail);
  checkClosings(byId, failedId, detail);
  check('rethrown error is smoke boom', caught instanceof Error && caught.message === 'smoke boom', String(caught));
};

const main = async (): Promise<void> => {
  console.log(colors.bold('\nstage prompt closing llm.adapter line smoke test\n'));
  await runStagePrompts();
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
