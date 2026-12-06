/**
 * Manual smoke test: skill-gate.sh check-stop blocks Codex turns that edited code without loading
 * both team skills; `load` prints the sentinels that unlock the session
 *
 * Run: nr test:manual skill-gate-codex-stop-gate.smoke
 *
 * Verifies:
 *   1. a transcript with only message items passes silently
 *   2. a transcript with an apply_patch tool call and no sentinels blocks, citing skill-gate.sh load
 *   3. "apply_patch" appearing only in assistant prose does not trigger the gate
 *   4. WF_MANAGED_SESSION=1 passes silently even on a blocking transcript
 *   5. load exits 0 and prints all WF_SKILL_LOADED sentinels plus recognizable skill content
 *   6. one sentinel in the transcript still blocks; both sentinels unlock
 *   7. a missing or absent transcript_path passes silently
 *   9. Dockerfile and nest .ts patches (relative paths resolved against cwd) need the ecs and nestjs sentinels
 *   8. a .vue apply_patch header also requires the nuxt sentinel and a .tsx/.jsx header requires
 *      react; .ts and prose do not
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { colors } from './support/colors';
import { createReporter, summarise } from './support/reporter';
import { isSilentPass, runGate, stopInput } from './support/skill-gate-harness';

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const messageLine = (text: string): string =>
  JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text }] } });

const applyPatchLine = JSON.stringify({
  type: 'response_item',
  payload: { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch' },
});

const patchLine = (patchBody: string): string =>
  JSON.stringify({
    type: 'response_item',
    payload: { type: 'custom_tool_call', name: 'apply_patch', input: patchBody },
  });

const patchFor = (file: string, verb = 'Update'): string =>
  `*** Begin Patch\n*** ${verb} File: ${file}\n*** End Patch`;

const functionCallPatchLine = (patchBody: string): string =>
  JSON.stringify({
    type: 'response_item',
    payload: { type: 'function_call', name: 'apply_patch', arguments: JSON.stringify({ input: patchBody }) },
  });

const sentinelLine = (skill: string): string =>
  JSON.stringify({
    type: 'response_item',
    payload: { type: 'custom_tool_call_output', output: `WF_SKILL_LOADED: ${skill}` },
  });

const blockReason = (stdout: string): string | undefined => {
  try {
    const parsed = JSON.parse(stdout) as { decision?: string; reason?: string };
    return parsed.decision === 'block' ? parsed.reason : undefined;
  } catch {
    return undefined;
  }
};

const appendLine = (transcript: string, line: string): void => fs.appendFileSync(transcript, `${line}\n`);

const checkMessageOnlyTranscript = (transcript: string): void => {
  console.log(colors.bold('Test 1: message-only transcript passes'));
  appendLine(transcript, messageLine('hi'));
  const result = runGate('check-stop', { input: stopInput(transcript) });
  assert('no edits passes silently', isSilentPass(result), result.stdout + result.stderr);
};

const checkProseMentionDoesNotTrigger = (workDir: string): void => {
  console.log(colors.bold('\nTest 2: apply_patch in prose does not trigger'));
  const proseTranscript = path.join(workDir, 'prose.jsonl');
  appendLine(proseTranscript, messageLine('we could use apply_patch here'));
  const result = runGate('check-stop', { input: stopInput(proseTranscript) });
  assert('prose mention passes silently', isSilentPass(result), result.stdout + result.stderr);
};

const checkEditsWithoutSkillsBlock = (transcript: string): void => {
  console.log(colors.bold('\nTest 3: edits without skills block'));
  appendLine(transcript, applyPatchLine);
  const result = runGate('check-stop', { input: stopInput(transcript) });
  const reason = blockReason(result.stdout);
  assert('apply_patch without sentinels blocks', reason !== undefined, result.stdout + result.stderr);
  assert('block reason cites skill-gate.sh load', (reason ?? '').includes('skill-gate.sh') && (reason ?? '').includes(' load'), reason);
  assert('block reason has no machine-specific wf path', !(reason ?? '').includes('~/Projects/wf'), reason);
};

const checkHeadlessBypass = (transcript: string): void => {
  console.log(colors.bold('\nTest 4: headless bypass'));
  const result = runGate('check-stop', { input: stopInput(transcript), env: { WF_MANAGED_SESSION: '1' } });
  assert('WF_MANAGED_SESSION=1 passes silently', isSilentPass(result), result.stdout + result.stderr);
};

const gateSkills = [
  'coding-style',
  'test-driven-development',
  'typescript',
  'nuxt',
  'react',
  'ux',
  'nestjs',
  'express',
  'typeorm',
  'serverless',
  'ecs',
];

const checkLoadPrintsSentinelsAndContent = (): void => {
  console.log(colors.bold('\nTest 5: load prints sentinels and skill content'));
  const result = runGate('load');
  assert('load exits 0', result.status === 0, result.stderr);
  for (const skill of gateSkills) {
    assert(`prints ${skill} sentinel`, result.stdout.includes(`WF_SKILL_LOADED: ${skill}`));
    assert(`prints ${skill} frontmatter`, result.stdout.includes(`name: ${skill}`));
  }
  assert('prints test-driven-development content', result.stdout.includes('The iron law'));
};

const checkSentinelsUnlock = (transcript: string): void => {
  console.log(colors.bold('\nTest 6: sentinels unlock the session'));
  appendLine(transcript, sentinelLine('coding-style'));
  const partial = runGate('check-stop', { input: stopInput(transcript) });
  assert('one sentinel still blocks', blockReason(partial.stdout) !== undefined, partial.stdout + partial.stderr);
  appendLine(transcript, sentinelLine('test-driven-development'));
  const unlocked = runGate('check-stop', { input: stopInput(transcript) });
  assert('both sentinels pass silently', isSilentPass(unlocked), unlocked.stdout + unlocked.stderr);
};

const checkMissingTranscriptPasses = (workDir: string): void => {
  console.log(colors.bold('\nTest 7: missing transcript passes'));
  const absentPath = runGate('check-stop', { input: stopInput(path.join(workDir, 'nope.jsonl')) });
  assert('nonexistent transcript_path passes silently', isSilentPass(absentPath), absentPath.stdout + absentPath.stderr);
  const absentField = runGate('check-stop', { input: stopInput() });
  assert('absent transcript_path passes silently', isSilentPass(absentField), absentField.stdout + absentField.stderr);
};

const writeTranscript = (file: string, lines: string[]): void => {
  for (const line of lines) {
    appendLine(file, line);
  }
};

const universalSentinels = [sentinelLine('coding-style'), sentinelLine('test-driven-development')];
const typescriptSentinels = [...universalSentinels, sentinelLine('typescript')];

const checkFrontendHeaderNeedsSentinel = (
  workDir: string,
  label: string,
  patchTranscriptLine: string,
  skills = ['nuxt', 'ux'],
): void => {
  const transcript = path.join(workDir, `frontend-${label.replaceAll(/\W/g, '_')}.jsonl`);
  writeTranscript(transcript, [patchTranscriptLine, ...typescriptSentinels]);
  const blocked = runGate('check-stop', { input: stopInput(transcript) });
  assert(`${label} blocks without frontend sentinel`, blockReason(blocked.stdout) !== undefined, blocked.stdout);
  for (const skill of skills) appendLine(transcript, sentinelLine(skill));
  const unlocked = runGate('check-stop', { input: stopInput(transcript) });
  assert(`${label} passes with frontend sentinel`, isSilentPass(unlocked), unlocked.stdout + unlocked.stderr);
};

const checkMixedPatchNeedsBothSentinels = (workDir: string): void => {
  const transcript = path.join(workDir, 'mixed.jsonl');
  writeTranscript(transcript, [
    patchLine(patchFor('src/a.vue')),
    patchLine(patchFor('src/a.tsx')),
    ...typescriptSentinels,
    sentinelLine('nuxt'),
  ]);
  const blocked = runGate('check-stop', { input: stopInput(transcript) });
  assert('.vue and .tsx patches block with only the nuxt sentinel', blockReason(blocked.stdout) !== undefined, blocked.stdout);
  appendLine(transcript, sentinelLine('react'));
  appendLine(transcript, sentinelLine('ux'));
  const unlocked = runGate('check-stop', { input: stopInput(transcript) });
  assert('.vue and .tsx patches pass with both sentinels', isSilentPass(unlocked), unlocked.stdout + unlocked.stderr);
};

const checkNonFrontendPatchesPass = (workDir: string): void => {
  const tsTranscript = path.join(workDir, 'ts.jsonl');
  writeTranscript(tsTranscript, [patchLine(patchFor('src/a.ts')), ...typescriptSentinels]);
  const ts = runGate('check-stop', { input: stopInput(tsTranscript) });
  assert('.ts patch passes with universal and typescript sentinels', isSilentPass(ts), ts.stdout + ts.stderr);
  const proseTranscript = path.join(workDir, 'vue-prose.jsonl');
  writeTranscript(proseTranscript, [
    messageLine('*** Update File: src/a.vue'),
    patchLine(patchFor('src/a.ts')),
    ...typescriptSentinels,
  ]);
  const prose = runGate('check-stop', { input: stopInput(proseTranscript) });
  assert('.vue only in a message passes silently', isSilentPass(prose), prose.stdout + prose.stderr);
};

const checkFrontendPatchNeedsFrontendSentinel = (workDir: string): void => {
  console.log(colors.bold('\nTest 8: frontend patches need their stack skill sentinel'));
  checkFrontendHeaderNeedsSentinel(workDir, 'Update src/a.vue', patchLine(patchFor('src/a.vue')));
  for (const verb of ['Add', 'Delete']) {
    checkFrontendHeaderNeedsSentinel(workDir, `${verb} src/b.vue`, patchLine(patchFor('src/b.vue', verb)));
  }
  checkFrontendHeaderNeedsSentinel(workDir, 'function_call src/c.vue', functionCallPatchLine(patchFor('src/c.vue')));
  for (const file of ['src/a.tsx', 'src/a.jsx']) {
    checkFrontendHeaderNeedsSentinel(workDir, `Update ${file}`, patchLine(patchFor(file)), ['react', 'ux']);
  }
  checkMixedPatchNeedsBothSentinels(workDir);
  checkNonFrontendPatchesPass(workDir);
};

const writeNestPackage = (workDir: string): string => {
  const nestDir = path.join(workDir, 'nest-app');
  fs.mkdirSync(path.join(nestDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(nestDir, 'package.json'), JSON.stringify({ dependencies: { '@nestjs/core': '^11' } }));
  return nestDir;
};

const checkStackPatchNeedsSentinel = (workDir: string, file: string, skill: string, cwd: string): void => {
  const transcript = path.join(workDir, `stack-${file.replaceAll(/\W/g, '_')}.jsonl`);
  writeTranscript(transcript, [patchLine(patchFor(file)), ...typescriptSentinels]);
  const input = JSON.stringify({ cwd, transcript_path: transcript });
  const blocked = runGate('check-stop', { input });
  assert(`${file} blocks without ${skill} sentinel`, blockReason(blocked.stdout) !== undefined, blocked.stdout);
  appendLine(transcript, sentinelLine(skill));
  const unlocked = runGate('check-stop', { input });
  assert(`${file} passes with ${skill} sentinel`, isSilentPass(unlocked), unlocked.stdout + unlocked.stderr);
};

const checkStackPatchesNeedStackSentinels = (workDir: string): void => {
  console.log(colors.bold('\nTest 9: stack patches need their stack skill sentinel'));
  checkStackPatchNeedsSentinel(workDir, 'Dockerfile', 'ecs', '/x');
  checkStackPatchNeedsSentinel(workDir, 'serverless.yml', 'serverless', '/x');
  checkStackPatchNeedsSentinel(workDir, 'src/a.service.ts', 'nestjs', writeNestPackage(workDir));
};

const runChecks = (workDir: string): void => {
  const transcript = path.join(workDir, 'rollout.jsonl');
  checkMessageOnlyTranscript(transcript);
  checkProseMentionDoesNotTrigger(workDir);
  checkEditsWithoutSkillsBlock(transcript);
  checkHeadlessBypass(transcript);
  checkLoadPrintsSentinelsAndContent();
  checkSentinelsUnlock(transcript);
  checkMissingTranscriptPasses(workDir);
  checkFrontendPatchNeedsFrontendSentinel(workDir);
  checkStackPatchesNeedStackSentinels(workDir);
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  skill-gate Codex stop gate smoke test\n')));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-skill-gate-'));
  try {
    runChecks(workDir);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  summarise(counts);
};

main();
