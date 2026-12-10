import * as fs from 'node:fs';
import * as path from 'node:path';
import { setupReviewHarness, type ReviewHarness } from './review-cli-harness';

export const approvalPromptMarker = 'Decide whether this change is approved';
export const approvalModel = 'gpt-approval-model';

export type CodexApprovalScenario = { approvalReplies: string[] };

const fakeCodexSource = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const here = __dirname;
if (process.argv[2] === '--version') {
  console.log('codex-cli 0.150.0');
  process.exit(0);
}
const { reviewJson, approvalReplies, approvalMarker, countFile, promptDir, approvalStateFile } =
  JSON.parse(fs.readFileSync(path.join(here, 'scenario.json'), 'utf8'));
fs.appendFileSync(countFile, 'x\\n');
const n = fs.readFileSync(countFile, 'utf8').split('\\n').filter(Boolean).length;
let input = '';
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(promptDir, n + '.txt'), process.argv.slice(2).join('\\n') + '\\n' + input);
  if (input.includes(approvalMarker)) fs.writeFileSync(approvalStateFile, '0');
  const inApproval = fs.existsSync(approvalStateFile);
  const approvalIndex = inApproval ? Number(fs.readFileSync(approvalStateFile, 'utf8')) : 0;
  if (inApproval) fs.writeFileSync(approvalStateFile, String(approvalIndex + 1));
  const reply = inApproval
    ? approvalReplies[Math.min(approvalIndex, approvalReplies.length - 1)]
    : input.includes('Output contract') ? reviewJson : 'Summary.';
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'tid-' + n }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: reply } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
});
`;

const approvalConfig = [
  'module.exports = {',
  "  ai: [{ provider: 'openai', model: 'gpt-5.1-codex', default: true, apiKey: 'test-key' }],",
  '  stages: {',
  "    review: { provider: 'openai', backend: 'cli', model: 'gpt-5.1-codex',",
  `      approval: { provider: 'openai', backend: 'cli', model: '${approvalModel}' } },`,
  '  },',
  '};',
  '',
].join('\n');

const approvedReview = { summary: 'Smoke review', issues: [], suggestions: [], approved: true, traceProvenance: 'unavailable' };

export const setupCodexApprovalHarness = (prefix: string, scenario: CodexApprovalScenario): ReviewHarness => {
  const harness = setupReviewHarness(prefix, approvedReview);
  fs.writeFileSync(path.join(harness.repoDir, 'wf.config.js'), approvalConfig, 'utf-8');
  fs.writeFileSync(path.join(harness.binDir, 'scenario.json'), JSON.stringify({
    reviewJson: JSON.stringify(approvedReview),
    approvalReplies: scenario.approvalReplies,
    approvalMarker: approvalPromptMarker,
    countFile: harness.countFile,
    promptDir: harness.promptDir,
    approvalStateFile: path.join(harness.tempRoot, 'approval-state.txt'),
  }));
  fs.writeFileSync(path.join(harness.binDir, 'codex'), fakeCodexSource, { mode: 0o755 });
  return harness;
};
