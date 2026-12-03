import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createReporter } from './reporter';

export { createAnchoredReposDir, runAnchoredCli } from './anchored-command-harness';
export type { AnchoredCliRun, AnchoredReposDir } from './anchored-command-harness';
export { writeProviderConfig } from './repos-dir-harness';

export const gitInit = (dir: string): void => {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
};

export const writeFile = (file: string, content = ''): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

export const todayStamp = (): string => new Date().toISOString().slice(0, 10);

const childFiles = (dir: string, entry: fs.Dirent): string[] => {
  if (!entry.isDirectory()) return [entry.name];
  if (entry.name === '.git') return [];
  return listFiles(path.join(dir, entry.name)).map(child => path.join(entry.name, child));
};

export const listFiles = (dir: string): string[] => {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap(entry => childFiles(dir, entry))
    .sort((a, b) => a.localeCompare(b));
};

export const snapshotTree = (dir: string): string =>
  listFiles(dir).map(file => `${file}:${fs.statSync(path.join(dir, file)).mtimeMs}`).join('\n');

export const hasLine = (output: string, line: string): boolean => output.split('\n').some(l => l.trim() === line);

export const createChecker = (): { counts: ReturnType<typeof createReporter>['counts']; check: (ok: boolean, label: string, detail?: string) => void } => {
  const { counts, pass, fail } = createReporter();
  const check = (ok: boolean, label: string, detail = ''): void => (ok ? pass(label) : fail(label, detail.slice(0, 600)));
  return { counts, check };
};

export const runMain = (main: () => void): void => {
  try {
    main();
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
};
