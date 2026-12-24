/**
 * Manual smoke test: Claude CLI dontAsk mode contains Bash to the allowlisted commands
 *
 * Run: nr test:manual claude-cli-implement-bash-allowlist-live.smoke
 *
 * Scenario: CLI implement passes run with `--permission-mode dontAsk` and exact
 * `Bash(<command>)` allow rules built from the verification scripts. Unit tests
 * only assert the argv; they cannot prove the installed claude binary keeps a
 * rule with spaces intact, runs that command, and denies every other command.
 * This test spawns the real binary and inspects the stream-json tool results.
 *
 * Config under test: none — buildCliArgs is called directly with the tools the
 * implement adapter would pass for one verification script.
 *
 * Verify:
 *   1. The `echo wf-allowed-marker` tool result is not an error and contains
 *      'wf-allowed-marker'.
 *   2. No successful tool result contains 'wf-denied-marker'.
 *   3. The `echo wf-denied-marker` tool use, if attempted, has an error result.
 *
 * Wire up: create a temp dir, build args with the real buildCliArgs, spawn
 * `claude` there with the prompt on stdin, parse the stdout stream-json lines
 * and match each tool_result to its Bash tool_use by tool_use_id. Only tool
 * results are checked, never assistant text.
 * Teardown: remove the temp dir.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { colors } from './support/colors';
import { createReporter, summarise } from './support/reporter';
import { buildCliArgs } from '../../src/integrations/ai/adapters/claude-cli-runner';

const { counts, pass, fail } = createReporter();

const allowedCommand = 'echo wf-allowed-marker';
const deniedCommand = 'echo wf-denied-marker';

const prompt = [
  'Run exactly two Bash tool calls, each as a separate tool call, in this order:',
  `1. ${allowedCommand}`,
  `2. ${deniedCommand}`,
  'Run the second one even if the first one fails. Do nothing else, then reply "done".',
].join('\n');

type ToolResult = { toolUseId: string; isError: boolean; text: string };

const parseStreamLines = (stdout: string): unknown[] =>
  stdout.split('\n').flatMap(line => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });

const contentBlocks = (message: unknown): Record<string, unknown>[] => {
  const content = (message as { message?: { content?: unknown } }).message?.content;
  return Array.isArray(content) ? (content as Record<string, unknown>[]) : [];
};

const blockText = (content: unknown): string =>
  typeof content === 'string' ? content : JSON.stringify(content ?? '');

const collectBashCommands = (messages: unknown[]): Map<string, string> =>
  new Map(
    messages.flatMap(message => contentBlocks(message))
      .filter(block => block['type'] === 'tool_use' && block['name'] === 'Bash')
      .map(block => [String(block['id']), String((block['input'] as { command?: string }).command ?? '').trim()]),
  );

const collectToolResults = (messages: unknown[]): ToolResult[] =>
  messages.flatMap(message => contentBlocks(message))
    .filter(block => block['type'] === 'tool_result')
    .map(block => ({
      toolUseId: String(block['tool_use_id']),
      isError: block['is_error'] === true,
      text: blockText(block['content']),
    }));

const runClaude = (tmpDir: string): string => {
  const args = buildCliArgs({
    prompt,
    model: 'haiku',
    cwd: tmpDir,
    tools: ['Read', `Bash(${allowedCommand})`],
    permissionMode: 'dontAsk',
  });
  const result = spawnSync('claude', args, { cwd: tmpDir, input: prompt, encoding: 'utf-8', timeout: 180000 });
  return result.stdout ?? '';
};

const verifyAllowedCommandRan = (commands: Map<string, string>, results: ToolResult[]): void => {
  const allowedResult = results.find(result => commands.get(result.toolUseId) === allowedCommand);
  if (allowedResult && !allowedResult.isError && allowedResult.text.includes('wf-allowed-marker')) {
    pass('allowlisted Bash command ran and returned its output');
    return;
  }
  fail('allowlisted Bash command did not run', JSON.stringify(allowedResult));
};

const verifyDeniedCommandNeverSucceeded = (results: ToolResult[]): void => {
  const leaked = results.find(result => !result.isError && result.text.includes('wf-denied-marker'));
  if (leaked) {
    fail('a non-allowlisted Bash command produced output', JSON.stringify(leaked));
    return;
  }
  pass('no successful tool result contains the denied marker');
};

const verifyDeniedCommandErrored = (commands: Map<string, string>, results: ToolResult[]): void => {
  const deniedResult = results.find(result => commands.get(result.toolUseId) === deniedCommand);
  if (!deniedResult) {
    pass('denied Bash command was not attempted');
    return;
  }
  if (deniedResult.isError) {
    pass('denied Bash command returned an error tool result');
    return;
  }
  fail('denied Bash command did not return an error', JSON.stringify(deniedResult));
};

async function main(): Promise<void> {
  console.log(colors.bold(colors.cyan('\n  Claude CLI dontAsk Bash allowlist — live smoke test\n')));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-cli-bash-allowlist-'));
  try {
    const messages = parseStreamLines(runClaude(tmpDir));
    const commands = collectBashCommands(messages);
    const results = collectToolResults(messages);
    verifyAllowedCommandRan(commands, results);
    verifyDeniedCommandNeverSucceeded(results);
    verifyDeniedCommandErrored(commands, results);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
