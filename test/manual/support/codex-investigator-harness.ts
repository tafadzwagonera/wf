import * as fs from 'node:fs';
import * as path from 'node:path';
import { setupReviewHarness, type ReviewHarness } from './review-cli-harness';

export type CodexSpawn = { threadId: string; role?: string };

export type CodexInvestigatorScenario = { reviewJson: string; spawnsPerMainTurn: CodexSpawn[][] };

export type CodexInvestigatorHarness = ReviewHarness & { codexHome: string; captureDir: string };

const fakeCodexSource = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] === '--version') {
  console.log('codex-cli 0.166.0');
  process.exit(0);
}
const { reviewJson, spawnsPerMainTurn, countFile, promptDir, captureDir, mainTurnFile } =
  JSON.parse(fs.readFileSync(path.join(__dirname, 'scenario.json'), 'utf8'));
fs.appendFileSync(countFile, 'x\\n');
const n = fs.readFileSync(countFile, 'utf8').split('\\n').filter(Boolean).length;
const emit = message => console.log(JSON.stringify(message));
const configFileArg = process.argv.find(arg => arg.startsWith('agents.wf_investigator.config_file='));
if (configFileArg) {
  const rolePath = JSON.parse(configFileArg.slice(configFileArg.indexOf('=') + 1));
  if (fs.existsSync(rolePath)) fs.copyFileSync(rolePath, path.join(captureDir, n + '.toml'));
}
const sessionDir = () => {
  const now = new Date();
  const pad = value => String(value).padStart(2, '0');
  const parts = [String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate())];
  return path.join(process.env.CODEX_HOME, 'sessions', ...parts);
};
const writeRollout = spawn => {
  if (!spawn.role) return;
  fs.mkdirSync(sessionDir(), { recursive: true });
  const meta = { type: 'session_meta', payload: { id: spawn.threadId, agent_role: spawn.role } };
  fs.writeFileSync(path.join(sessionDir(), 'rollout-2026-12-14T00-00-00-' + spawn.threadId + '.jsonl'), JSON.stringify(meta) + '\\n');
};
let input = '';
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(promptDir, n + '.txt'), process.argv.slice(2).join('\\n') + '\\n' + input);
  emit({ type: 'thread.started', thread_id: 'tid-' + n });
  const isMainTurn = input.includes('Output contract');
  if (isMainTurn) {
    fs.appendFileSync(mainTurnFile, 'x\\n');
    const turn = fs.readFileSync(mainTurnFile, 'utf8').split('\\n').filter(Boolean).length;
    const spawns = spawnsPerMainTurn[Math.min(turn, spawnsPerMainTurn.length) - 1] || [];
    spawns.forEach((spawn, i) => {
      writeRollout(spawn);
      emit({ type: 'item.completed', item: {
        id: 'spawn-' + n + '-' + i, type: 'collab_tool_call', tool: 'spawn_agent', receiver_thread_ids: [spawn.threadId],
      } });
    });
  }
  emit({ type: 'item.completed', item: { type: 'agent_message', text: isMainTurn ? reviewJson : 'Summary.' } });
  emit({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
});
`;

const codexReviewConfig = [
  'module.exports = {',
  "  ai: [{ provider: 'openai', model: 'gpt-5.1-codex', default: true, apiKey: 'test-key' }],",
  "  stages: { review: { provider: 'openai', backend: 'cli', model: 'gpt-5.1-codex' } },",
  '};',
  '',
].join('\n');

const createCodexLayout = (base: ReviewHarness): CodexInvestigatorHarness => {
  const harness = {
    ...base, codexHome: path.join(base.tempRoot, 'codex-home'), captureDir: path.join(base.tempRoot, 'capture'),
  };
  for (const dir of [harness.codexHome, harness.captureDir]) fs.mkdirSync(dir, { recursive: true });
  return harness;
};

export const setupCodexInvestigatorHarness = (
  prefix: string, scenario: CodexInvestigatorScenario,
): CodexInvestigatorHarness => {
  const harness = createCodexLayout(setupReviewHarness(prefix, {}));
  fs.writeFileSync(path.join(harness.repoDir, 'wf.config.js'), codexReviewConfig, 'utf-8');
  fs.writeFileSync(path.join(harness.binDir, 'scenario.json'), JSON.stringify({
    ...scenario,
    countFile: harness.countFile,
    promptDir: harness.promptDir,
    captureDir: harness.captureDir,
    mainTurnFile: path.join(harness.tempRoot, 'main-turns.txt'),
  }));
  fs.writeFileSync(path.join(harness.binDir, 'codex'), fakeCodexSource, { mode: 0o755 });
  return harness;
};

export const readRoleConfigPath = (recordedCall: string): string | undefined => {
  const arg = recordedCall.split('\n').find(line => line.startsWith('agents.wf_investigator.config_file='));
  return arg ? JSON.parse(arg.slice(arg.indexOf('=') + 1)) : undefined;
};

export const readCapturedRole = (harness: CodexInvestigatorHarness, callNumber: number): string => {
  const capturePath = path.join(harness.captureDir, `${callNumber}.toml`);
  return fs.existsSync(capturePath) ? fs.readFileSync(capturePath, 'utf-8') : '';
};
