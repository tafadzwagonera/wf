/**
 * Manual smoke test: a wf.config listing ux has the ux SKILL.md inlined into the stage prompt fragment
 *
 * Run: nr test:manual ux-skill-prompt-inlining.smoke
 *
 * Prerequisites: yarn build  (dist/skills/content/ux must exist)
 *
 * Verifies:
 *   1. dist/skills/content/ux/SKILL.md exists and is identical to src
 *   2. a config listing ux on implement yields a fragment containing "prefers-reduced-motion"
 *   3. that fragment does not contain "RTK Query" or "Pinia"
 *   4. a config without ux yields a fragment without "prefers-reduced-motion"
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { colors } from './support/colors';
import { AppModule } from '../../src/app.module';
import { initializeWfConfig } from '../../src/config/wf-config-loader';
import { buildSkillPromptFragment } from '../../src/skills';
import { createReporter, summarise } from './support/reporter';
import { contentDir, repoRoot } from './support/skills-sync-harness';

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const backendLabel = 'claude-cli';
const motionMarker = 'prefers-reduced-motion';

const writeConfig = (skills: string[]): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-ux-inlining-'));
  const content = [
    'export default {',
    "  ai: [{ provider: 'anthropic', model: 'claude-sonnet-4-6', apiKey: 'test-key', default: true }],",
    '  stages: {',
    `    implement: { provider: 'anthropic', backend: 'cli', skills: ${JSON.stringify(skills)} },`,
    '  },',
    '};',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'wf.config.ts'), content, 'utf-8');
  return dir;
};

const fragmentFor = async (skills: string[]): Promise<string> => {
  const dir = writeConfig(skills);
  await initializeWfConfig(dir);
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  try {
    const ids = app.get(ConfigService).get<string[]>('stages.implement.skills') ?? [];
    return await buildSkillPromptFragment(ids, backendLabel, colors.gray);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const checkDistAsset = (): void => {
  console.log(colors.bold('Test 1: dist ships the ux skill'));
  const distFile = path.join(repoRoot, 'dist', 'skills', 'content', 'ux', 'SKILL.md');
  const distContent = fs.existsSync(distFile) ? fs.readFileSync(distFile) : undefined;
  assert('dist ux SKILL.md exists', distContent !== undefined, distFile);
  assert(
    'dist ux SKILL.md identical to src',
    distContent !== undefined && distContent.equals(fs.readFileSync(path.join(contentDir, 'ux', 'SKILL.md'))),
  );
};

const checkFragmentWithUx = async (): Promise<void> => {
  console.log(colors.bold('\nTest 2: ux configured'));
  const fragment = await fragmentFor(['ux']);
  assert(`fragment contains ${motionMarker}`, fragment.includes(motionMarker));
  assert('fragment omits RTK Query', !fragment.includes('RTK Query'));
  assert('fragment omits Pinia', !fragment.includes('Pinia'));
};

const checkFragmentWithoutUx = async (): Promise<void> => {
  console.log(colors.bold('\nTest 3: ux not configured'));
  const fragment = await fragmentFor(['typescript']);
  assert(`fragment omits ${motionMarker}`, !fragment.includes(motionMarker));
};

const main = async (): Promise<void> => {
  console.log(colors.bold(colors.cyan('\n  ux skill prompt inlining smoke test\n')));
  checkDistAsset();
  await checkFragmentWithUx();
  await checkFragmentWithoutUx();
  summarise(counts);
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
