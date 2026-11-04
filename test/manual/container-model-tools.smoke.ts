/**
 * Manual Test: the Docker image ships the tools the models' Bash and Grep tools need
 *
 * Run: nr test:manual container-model-tools.smoke
 *
 * Verifies:
 *   1. `docker compose run` exits 0
 *   2. bash is installed (first line starts with "GNU bash")
 *   3. ripgrep is installed (second line starts with "ripgrep")
 *   4. USE_BUILTIN_RIPGREP is 0 (third line)
 *   5. `wf --help` still works inside the image (fourth line starts with "Usage: wf")
 *
 * Needs a running Docker daemon and a built image (`docker compose build`). Spends no API credits.
 */
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createReporter, summarise } from './support/reporter';

const { counts, pass, fail } = createReporter();

const projectRoot = path.resolve(__dirname, '../..');
const PROBE_SCRIPT = [
  'bash --version | head -1',
  'rg --version | head -1',
  'echo $USE_BUILTIN_RIPGREP',
  'node dist/main.js --help | head -1',
].join('; ');

const dockerIsRunning = (): boolean => spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

const probeImage = (): { status: number | null; lines: string[] } => {
  const result = spawnSync(
    'docker', ['compose', 'run', '--rm', '-T', '--entrypoint', 'sh', 'wf', '-c', PROBE_SCRIPT],
    { cwd: projectRoot, encoding: 'utf-8', timeout: 5 * 60 * 1000 },
  );
  return { status: result.status, lines: (result.stdout ?? '').split('\n').map(line => line.trim()) };
};

const check = (label: string, ok: boolean, detail: string): void => {
  if (ok) pass(label);
  else fail(label, detail);
};

const verifyProbe = ({ status, lines }: { status: number | null; lines: string[] }): void => {
  check('docker compose run exits 0', status === 0, `exit status ${status}`);
  check('bash is installed', lines[0]?.startsWith('GNU bash') ?? false, `line 1: ${lines[0]}`);
  check('ripgrep is installed', lines[1]?.startsWith('ripgrep') ?? false, `line 2: ${lines[1]}`);
  check('USE_BUILTIN_RIPGREP is 0', lines[2] === '0', `line 3: ${lines[2]}`);
  check('wf --help still works', lines[3]?.startsWith('Usage: wf') ?? false, `line 4: ${lines[3]}`);
};

async function main(): Promise<void> {
  console.log('\n Docker image: tools the models need\n');
  if (dockerIsRunning()) verifyProbe(probeImage());
  else console.log('  SKIP  docker info failed; start Docker first');
  summarise(counts);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
