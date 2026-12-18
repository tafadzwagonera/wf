import * as fs from 'node:fs';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { cleanupReviewHarness, runReviewCli, setupReviewHarness, type ReviewHarness } from './review-cli-harness';
import { readAgentLogs } from './subagent-narration';

export const DESCRIPTION = 'trace refund callers';
export const NARRATION = 'Plan mode is active, so I will keep to read-only lookups.';
export const FINAL_ANSWER = 'All answers are below (src/api.js:12).';

export type TranscriptRecord = { text: string; stopReason: 'tool_use' | 'end_turn' };

export type BackgroundScenario = {
  prefix: string;
  transcript: TranscriptRecord[];
  summary: string;
};

export type BackgroundRun = {
  exitCode: number | null;
  output: string;
  agentLog: string;
  outputFile: string;
};

const review = { summary: 'Smoke review', issues: [], suggestions: [], approved: true };

const toTranscriptLine = ({ text, stopReason }: TranscriptRecord): string => JSON.stringify({
  type: 'assistant',
  message: { role: 'assistant', stop_reason: stopReason, content: [{ type: 'text', text }] },
});

const stubPreamble = `#!/usr/bin/env node
if (process.argv[2] === '--version') {
  console.log('2.1.316 (Claude Code)');
  process.exit(0);
}
const review = ${JSON.stringify({ traceProvenance: 'unavailable', ...review })};
const emit = message => console.log(JSON.stringify({ session_id: 'sess-1', ...message }));
process.stdin.on('data', () => {});
`;

const buildStubSource = (outputFile: string, summary: string): string => `${stubPreamble}process.stdin.on('end', () => {
  emit({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 't1', name: 'Agent', input: {
      description: ${JSON.stringify(DESCRIPTION)}, prompt: 'Trace refund().' } },
  ] } });
  emit({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 't1', content: [
      { type: 'text', text: 'Async agent launched successfully.\\nagentId: abc' }] },
  ] } });
  emit({ type: 'system', subtype: 'task_notification', tool_use_id: 't1', status: 'completed',
    summary: ${JSON.stringify(summary)}, output_file: ${JSON.stringify(outputFile)} });
  emit({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(review), num_turns: 1 });
});
`;

const writeScenarioFiles = (harness: ReviewHarness, { transcript, summary }: BackgroundScenario): string => {
  const outputFile = path.join(harness.tempRoot, 'task.output');
  fs.writeFileSync(outputFile, transcript.map(record => toTranscriptLine(record)).join('\n'));
  fs.writeFileSync(path.join(harness.binDir, 'claude'), buildStubSource(outputFile, summary), { mode: 0o755 });
  return outputFile;
};

export const runBackgroundScenario = (scenario: BackgroundScenario): BackgroundRun => {
  const harness = setupReviewHarness(scenario.prefix, review);
  try {
    const outputFile = writeScenarioFiles(harness, scenario);
    const { exitCode, output } = runReviewCli(harness, ['--skip-verification']);
    return {
      exitCode,
      output: stripVTControlCharacters(output),
      agentLog: readAgentLogs(harness.homeDir),
      outputFile,
    };
  } finally {
    cleanupReviewHarness(harness);
  }
};
