import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeProviderConfig } from './repos-dir-harness';

const distMain = path.join(__dirname, '../../../dist/main.js');
const runTimeoutInMs = 60_000;

export interface AnchoredCliRun {
  status: number | null;
  stdout: string;
  stderr: string;
  output: string;
}

export interface AnchoredReposDir {
  reposDir: string;
  wfHome: string;
  outsideDir: string;
  repoRoot: (name: string) => string;
  cleanup: () => void;
}

export const hasDistMain = (): boolean => fs.existsSync(distMain);

const createLayout = (): { base: string; reposDir: string; wfHome: string; outsideDir: string } => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wf-anchored-')));
  const layout = {
    base,
    reposDir: path.join(base, 'repos'),
    wfHome: path.join(base, 'home'),
    outsideDir: path.join(base, 'outside'),
  };
  fs.mkdirSync(layout.wfHome, { recursive: true });
  fs.mkdirSync(layout.outsideDir, { recursive: true });
  return layout;
};

export const createAnchoredReposDir = (repoNames: string[]): AnchoredReposDir => {
  const { base, reposDir, wfHome, outsideDir } = createLayout();
  for (const name of repoNames) writeProviderConfig(path.join(reposDir, name), 'anthropic');
  return {
    reposDir,
    wfHome,
    outsideDir,
    repoRoot: name => path.join(reposDir, name),
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
};

export const runAnchoredCli = (args: string[], cwd: string, dirs: AnchoredReposDir): AnchoredCliRun => {
  const env = { ...process.env, WF_REPOS_DIR: dirs.reposDir, WF_HOME: dirs.wfHome };
  const { status, stdout, stderr } = spawnSync('node', [distMain, ...args], {
    cwd,
    env,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: runTimeoutInMs,
  });
  return { status, stdout: stdout ?? '', stderr: stderr ?? '', output: `${stdout ?? ''}${stderr ?? ''}` };
};
