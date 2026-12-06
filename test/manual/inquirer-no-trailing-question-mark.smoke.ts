/**
 * Manual smoke test: PromptService prompts must not show inquirer's default `?` prefix
 *
 * Run: nr test:manual inquirer-no-trailing-question-mark.smoke.ts
 *
 * Verifies:
 *   Inquirer prefixes every prompt with a green `?` by default. This collides
 *   with question-phrased messages, producing a distracting leading `?`.
 *   Every PromptService method must send a blank prefix unless the caller passes one,
 *   and `inquirer` must be imported nowhere in src/ except PromptService.
 */
import { colors } from './support/colors';
import inquirer from 'inquirer';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PromptService } from '../../src/common/presentation/prompt.service';
import { createReporter, summarise } from './support/reporter';

type CapturedQuestion = { type: string; prefix?: string };
type PromptCall = (service: PromptService) => Promise<unknown>;

const { counts, pass, fail } = createReporter();
const srcDir = path.resolve(__dirname, '../../src');
const serviceFileName = 'prompt.service.ts';

const promptCalls: Record<string, PromptCall> = {
  select: service => service.select({ message: 'Pick one', choices: [{ name: 'A', value: 'a' }] }),
  confirm: service => service.confirm({ message: 'Continue' }),
  input: service => service.input({ message: 'Name' }),
  checkbox: service => service.checkbox({ message: 'Pick many', choices: [{ name: 'A', value: 'a' }] }),
  editor: service => service.editor({ message: 'Edit' }),
};

async function captureQuestion(call: PromptCall): Promise<CapturedQuestion> {
  const captured: CapturedQuestion[] = [];
  const originalPrompt = inquirer.prompt;
  (inquirer as any).prompt = async (questions: CapturedQuestion[]) => {
    captured.push(...questions);
    return { answer: undefined };
  };
  try {
    await call(new PromptService());
  } finally {
    (inquirer as any).prompt = originalPrompt;
  }
  return captured[0];
}

async function checkDefaultPrefixes(): Promise<void> {
  for (const [method, call] of Object.entries(promptCalls)) {
    const question = await captureQuestion(call);
    if (question?.prefix === ' ') pass(`${method} sends a blank prefix by default`);
    else fail(`${method} sends a blank prefix by default`, JSON.stringify(question));
  }
}

function collectTsFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return collectTsFiles(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [full] : [];
  });
}

function checkInquirerImportedOnlyByService(): void {
  const importPattern = /(?:from|import\()\s*['"]inquirer['"]/;
  const importers = collectTsFiles(srcDir)
    .filter(file => importPattern.test(fs.readFileSync(file, 'utf-8')))
    .map(file => path.basename(file));
  if (importers.length === 1 && importers[0] === serviceFileName) pass('only PromptService imports inquirer');
  else fail('only PromptService imports inquirer', importers.join(', '));
}

async function main(): Promise<void> {
  console.log(colors.bold('\nSmoke test: PromptService suppresses the default `?` prefix\n'));
  await checkDefaultPrefixes();
  checkInquirerImportedOnlyByService();
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
