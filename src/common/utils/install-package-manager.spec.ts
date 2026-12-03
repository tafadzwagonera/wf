import * as childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { restoreEnv, withEnv } from '../testing/env';
import { isPackageManagerAvailable } from './install-dependencies';
import {
  installPackageManager, NODE_ADVISORY, packageManagerInstallers, pinPackageManagerField, refreshPathAfterInstall,
} from './install-package-manager';

jest.mock('node:child_process', () => ({
  ...jest.requireActual('node:child_process'),
  spawn: jest.fn(),
}));
jest.mock('../logger/log-file-writer', () => ({ appendToLogFile: jest.fn() }));

const mockSpawn = childProcess.spawn as jest.Mock;

type MockChild = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: jest.Mock };

const createBareChild = (): MockChild => {
  const child = new EventEmitter() as MockChild;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = jest.fn();
  return child;
};

const createMockChild = (exitCode: number, output = ''): EventEmitter => {
  const child = createBareChild();
  setImmediate(() => {
    if (output) child.stderr.emit('data', Buffer.from(output));
    child.emit('close', exitCode);
  });
  return child;
};

let nodeBinDir: string;

const createNodeBin = (tools: string[]): void => {
  for (const tool of tools) fs.writeFileSync(path.join(nodeBinDir, tool), '#!/bin/sh\n', { mode: 0o755 });
  withEnv({ WF_NODE_PATH: path.join(nodeBinDir, 'node') });
};

describe('installPackageManager', () => {
  beforeEach(() => {
    nodeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-node-bin-'));
    mockSpawn.mockReset();
    mockSpawn.mockImplementation(() => createMockChild(0));
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    restoreEnv();
    fs.rmSync(nodeBinDir, { recursive: true, force: true });
  });

  it('lists an install method for every package manager and never mentions Homebrew', () => {
    expect(Object.keys(packageManagerInstallers)).toEqual(['npm', 'yarn', 'pnpm', 'bun', 'deno']);
    expect(JSON.stringify(packageManagerInstallers).toLowerCase()).not.toContain('brew');
  });

  it('treats npm as advisory and spawns nothing', async () => {
    const result = await installPackageManager({ packageManager: 'npm' });

    expect(result).toEqual({ ok: false, detail: NODE_ADVISORY, commands: [] });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it.each([
    ['bun' as const, 'curl -fsSL https://bun.sh/install | bash'],
    ['deno' as const, 'curl -fsSL https://deno.land/install.sh | sh'],
  ])('installs %s with the official script from the home directory', async (packageManager, script) => {
    const onCommand = jest.fn();

    const result = await installPackageManager({ packageManager, onCommand });

    expect(result.ok).toBe(true);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = mockSpawn.mock.calls[0];
    expect([command, args]).toEqual(['sh', ['-c', script]]);
    expect(options).toMatchObject({ cwd: os.homedir(), stdio: ['inherit', 'pipe', 'pipe'], timeout: 300000 });
    expect(onCommand).toHaveBeenCalledWith(`sh -c ${script}`);
  });

  it('installs yarn through corepack beside the system Node, defaulting to yarn@stable', async () => {
    createNodeBin(['node', 'corepack', 'npm']);

    const result = await installPackageManager({ packageManager: 'yarn' });

    const corepack = path.join(nodeBinDir, 'corepack');
    expect(result).toMatchObject({ ok: true, nodeBinDir });
    expect(mockSpawn.mock.calls[0].slice(0, 2)).toEqual([corepack, ['enable']]);
    expect(mockSpawn.mock.calls[1].slice(0, 2)).toEqual([corepack, ['prepare', 'yarn@stable', '--activate']]);
  });

  it('uses the declared version for pnpm', async () => {
    createNodeBin(['node', 'corepack', 'npm']);

    await installPackageManager({ packageManager: 'pnpm', version: '9.1.0' });

    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect(mockSpawn.mock.calls[0].slice(0, 2)).toEqual([path.join(nodeBinDir, 'corepack'), ['enable']]);
    expect(mockSpawn.mock.calls[1].slice(0, 2)).toEqual([
      path.join(nodeBinDir, 'corepack'), ['prepare', 'pnpm@9.1.0', '--activate'],
    ]);
  });

  it('falls back to npm install -g when spawning corepack itself errors', async () => {
    createNodeBin(['node', 'corepack', 'npm']);
    mockSpawn.mockImplementationOnce(() => {
      const child = createBareChild();
      setImmediate(() => child.emit('error', new Error('spawn corepack EACCES')));
      return child;
    });

    const result = await installPackageManager({ packageManager: 'yarn' });

    expect(result.ok).toBe(true);
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect(mockSpawn.mock.calls[0].slice(0, 2)).toEqual([path.join(nodeBinDir, 'corepack'), ['enable']]);
    expect(mockSpawn.mock.calls[1].slice(0, 2)).toEqual([path.join(nodeBinDir, 'npm'), ['install', '-g', 'yarn@latest']]);
  });

  it('keeps the real last 20 lines when a line is split across chunks', async () => {
    mockSpawn.mockImplementation(() => {
      const child = createBareChild();
      setImmediate(() => {
        const lines = Array.from({ length: 30 }, (_, i) => `line-${i}`).join('\n');
        child.stderr.emit('data', Buffer.from(lines.slice(0, lines.length - 3)));
        child.stderr.emit('data', Buffer.from(lines.slice(-3)));
        child.emit('close', 3);
      });
      return child;
    });

    const result = await installPackageManager({ packageManager: 'bun' });

    const detail = result.ok ? '' : result.detail;
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockSpawn.mock.calls[0].slice(0, 2)).toEqual(['sh', ['-c', 'curl -fsSL https://bun.sh/install | bash']]);
    expect(detail).toContain('line-29');
    expect(detail).toContain('line-10');
    expect(detail).not.toContain('line-9\n');
  });

  it('falls back to npm install -g when corepack enable fails', async () => {
    createNodeBin(['node', 'corepack', 'npm']);
    mockSpawn.mockImplementationOnce(() => createMockChild(1, 'EACCES'));

    const result = await installPackageManager({ packageManager: 'yarn', version: '1.22.22' });

    expect(result.ok).toBe(true);
    expect(mockSpawn.mock.calls[0].slice(0, 2)).toEqual([path.join(nodeBinDir, 'corepack'), ['enable']]);
    expect(mockSpawn.mock.calls[1].slice(0, 2)).toEqual([
      path.join(nodeBinDir, 'npm'), ['install', '-g', 'yarn@1.22.22'],
    ]);
  });

  it('uses npm install -g when corepack is absent', async () => {
    createNodeBin(['node', 'npm']);

    await installPackageManager({ packageManager: 'pnpm' });

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockSpawn.mock.calls[0].slice(0, 2)).toEqual([path.join(nodeBinDir, 'npm'), ['install', '-g', 'pnpm@latest']]);
  });

  it('prints the Node advisory and spawns nothing when no system Node exists', async () => {
    withEnv({ WF_NODE_PATH: undefined, PATH: '/nonexistent-wf-path' });

    const result = await installPackageManager({ packageManager: 'yarn' });

    expect(result).toMatchObject({ ok: false, detail: NODE_ADVISORY });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('reports the exit code and the output tail when the installer fails', async () => {
    mockSpawn.mockImplementation(() => createMockChild(7, 'curl: (6) could not resolve host'));

    const result = await installPackageManager({ packageManager: 'bun' });

    expect(result).toMatchObject({ ok: false, detail: expect.stringContaining('exited with code 7') });
    expect(result).toMatchObject({ detail: expect.stringContaining('could not resolve host') });
  });

  it('hands the kill function to the caller so Ctrl-C can stop the child', async () => {
    const onSpawn = jest.fn();

    await installPackageManager({ packageManager: 'bun', onSpawn });

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockSpawn.mock.calls[0].slice(0, 2)).toEqual(['sh', ['-c', 'curl -fsSL https://bun.sh/install | bash']]);
    expect(onSpawn).toHaveBeenCalledTimes(1);
    onSpawn.mock.calls[0][0]();
    const child = mockSpawn.mock.results[0].value as { kill: jest.Mock };
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });
});

describe('refreshPathAfterInstall', () => {
  let binRoot: string;

  beforeEach(() => {
    binRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-bun-install-'));
    fs.mkdirSync(path.join(binRoot, 'bin'));
    fs.writeFileSync(path.join(binRoot, 'bin', 'wf-fake-bun'), '#!/bin/sh\n', { mode: 0o755 });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    restoreEnv();
    fs.rmSync(binRoot, { recursive: true, force: true });
  });

  it('makes a freshly installed executable visible to isPackageManagerAvailable', () => {
    withEnv({ PATH: '/nonexistent-wf-path', BUN_INSTALL: binRoot });
    expect(isPackageManagerAvailable('wf-fake-bun' as never)).toBe(false);

    const added = refreshPathAfterInstall({ packageManager: 'bun' });

    expect(added).toContain(path.join(binRoot, 'bin'));
    expect(isPackageManagerAvailable('wf-fake-bun' as never)).toBe(true);
  });

  it('moves an installer directory already later on PATH to the front without duplicating it', () => {
    const binDir = path.join(binRoot, 'bin');
    withEnv({ PATH: `/nonexistent-wf-path:${binDir}`, BUN_INSTALL: binRoot, PNPM_HOME: '/nonexistent-wf-pnpm' });

    expect(refreshPathAfterInstall({ packageManager: 'bun' })).not.toContain(binDir);
    expect((process.env.PATH ?? '').split(path.delimiter)).toEqual([binDir, '/nonexistent-wf-path']);
  });

  it('prepends only the installed tool directory and leaves another tool where it was', () => {
    const bunBin = path.join(binRoot, 'bin');
    const denoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-deno-install-'));
    const denoBin = path.join(denoRoot, 'bin');
    fs.mkdirSync(denoBin);
    withEnv({ PATH: `/nonexistent-wf-path:${denoBin}`, BUN_INSTALL: binRoot, DENO_INSTALL: denoRoot });

    const added = refreshPathAfterInstall({ packageManager: 'bun' });

    fs.rmSync(denoRoot, { recursive: true, force: true });
    expect(added).toEqual([bunBin]);
    expect((process.env.PATH ?? '').split(path.delimiter)).toEqual([bunBin, '/nonexistent-wf-path', denoBin]);
  });

  it('prepends the Node bin directory for a Corepack-installed manager', () => {
    const nodeBin = path.join(binRoot, 'bin');
    withEnv({ PATH: '/nonexistent-wf-path', BUN_INSTALL: '/nonexistent-wf-bun' });

    const added = refreshPathAfterInstall({ packageManager: 'yarn', nodeBinDir: nodeBin });

    expect(added).toEqual([nodeBin]);
  });
});

describe('pinPackageManagerField', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-pin-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('inserts only the new key line into a file with an inline array and no trailing newline', () => {
    const file = path.join(dir, 'package.json');
    const original = '{\n  "name": "app",\n  "files": ["dist", "lib"]\n}';
    fs.writeFileSync(file, original);

    pinPackageManagerField({ packageJsonPath: file, value: 'pnpm@9.1.0' });

    const written = fs.readFileSync(file, 'utf-8');
    expect(written).toBe('{\n  "name": "app",\n  "files": ["dist", "lib"],\n  "packageManager": "pnpm@9.1.0"\n}');
    expect(JSON.parse(written).packageManager).toBe('pnpm@9.1.0');
  });

  it('adds the key to an empty object', () => {
    const file = path.join(dir, 'package.json');
    fs.writeFileSync(file, '{}\n');

    pinPackageManagerField({ packageJsonPath: file, value: 'yarn@1.22.22' });

    const written = fs.readFileSync(file, 'utf-8');
    expect(JSON.parse(written)).toEqual({ packageManager: 'yarn@1.22.22' });
  });

  it.each([
    ['two spaces and LF', '  ', '\n'],
    ['tabs and CRLF', '\t', '\r\n'],
  ])('appends packageManager as the last key with %s preserved', (_label, indent, eol) => {
    const file = path.join(dir, 'package.json');
    const original = `{${eol}${indent}"name": "app",${eol}${indent}"scripts": {${eol}${indent}${indent}"test": "jest"${eol}${indent}}${eol}}${eol}`;
    fs.writeFileSync(file, original);

    pinPackageManagerField({ packageJsonPath: file, value: 'yarn@1.22.22' });

    const expected = `{${eol}${indent}"name": "app",${eol}${indent}"scripts": {${eol}${indent}${indent}"test": "jest"${eol}${indent}},${eol}${indent}"packageManager": "yarn@1.22.22"${eol}}${eol}`;
    expect(fs.readFileSync(file, 'utf-8')).toBe(expected);
  });
});
