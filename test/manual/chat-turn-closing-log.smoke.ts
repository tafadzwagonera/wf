/**
 * Manual smoke test: concurrent investigation turns each print an opening and a closing llm.adapter
 * line sharing one call id.
 *
 * Run: nr test:manual chat-turn-closing-log.smoke.ts
 *
 * Drives a real InvestigationService over a real StageAgentService whose private anthropicChatTurn
 * is monkey-patched (no network). Identify returns two claims; each investigator turn answers after
 * a short delay so the two investigator turns overlap (concurrency 2).
 */
import { colors } from './support/colors';
import { StageAgentService } from '../../src/integrations/ai/stage-agent.service';
import { InvestigationService } from '../../src/investigation/investigation.service';
import { implementProfile } from '../../src/investigation/profiles/implement.profile';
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

const identifyReply = JSON.stringify({
  claims: [
    { id: 'a', kind: 'assumption', statement: 'first', files: [], steps: [1] },
    { id: 'b', kind: 'assumption', statement: 'second', files: [], steps: [2] },
  ],
});

const investigatorReply = JSON.stringify({ verdict: 'inconclusive', summary: 'stub', evidence: [] });

const delayInMs = 20;

const patchAnthropicChatTurn = (service: StageAgentService): void => {
  (service as unknown as Record<string, unknown>)['anthropicChatTurn'] = async (params: { userMessage: string }) => {
    const isIdentify = params.userMessage.startsWith('Plan:');
    if (!isIdentify) await new Promise(resolve => setTimeout(resolve, delayInMs));
    return {
      content: isIdentify ? identifyReply : investigatorReply,
      costUsd: 0.01,
      session: { provider: 'anthropic' },
    };
  };
};

const collectCallLines = (lines: string[]): Map<string, string[]> =>
  lines
    .filter(line => line.startsWith('ℹ llm.adapter call='))
    .reduce((byId, line) => {
      const id = /call=(\d+) /.exec(line)?.[1] ?? 'unknown';
      return byId.set(id, [...(byId.get(id) ?? []), line]);
    }, new Map<string, string[]>());

const checkCallLines = (byId: Map<string, string[]>, detail: string): void => {
  for (const [id, idLines] of byId) {
    const opening = idLines.filter(line => !line.includes('status=')).length;
    const closing = idLines.filter(line => line.includes('status=ok')).length;
    check(`call=${id}: one opening and one status=ok closing`, idLines.length === 2 && opening === 1 && closing === 1, detail);
  }
};

const setupInvestigationService = (): InvestigationService => {
  const config = buildConfigService({
    'ai.provider': 'anthropic', 'ai.model': 'claude-sonnet-4-6', 'stages.implement.backend': 'agent',
  });
  const stageAgentService = new StageAgentService(config, postProcessCodeReview);
  patchAnthropicChatTurn(stageAgentService);
  return new InvestigationService(stageAgentService);
};

const runInvestigation = async (): Promise<void> => {
  const investigationService = setupInvestigationService();
  const lines = await captureConsoleLogs(async () => {
    await investigationService.run({
      profile: implementProfile, input: 'plan text', target: { backend: 'agent' },
      repoDir: process.cwd(), logContext: 'chat-turn-closing-log-smoke', concurrency: 2,
    });
  });
  const byId = collectCallLines(lines);
  const detail = lines.join(' | ') || '(none)';
  check('3 distinct call ids (identify + two investigators)', byId.size === 3, detail);
  checkCallLines(byId, detail);
};

const main = async (): Promise<void> => {
  console.log(colors.bold('\nchatTurn closing llm.adapter line smoke test\n'));
  await runInvestigation();
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
