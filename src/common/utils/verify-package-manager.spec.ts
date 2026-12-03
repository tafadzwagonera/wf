import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { verifyPackageManager } from './verify-package-manager';

jest.mock('node:child_process', () => ({
  ...jest.requireActual('node:child_process'),
  execFileSync: jest.fn(),
}));
jest.mock('../logger/log-file-writer', () => ({ appendToLogFile: jest.fn() }));

const mockExecFileSync = childProcess.execFileSync as jest.Mock;

let projectRoot: string;

const missingBinary = (): never => {
  throw Object.assign(new Error('spawn yarn ENOENT'), { code: 'ENOENT' });
};

describe('verifyPackageManager', () => {
  beforeEach(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-verify-'));
    mockExecFileSync.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  it('returns the installed version and runs <pm> --version in the project root with a 5 s timeout', () => {
    mockExecFileSync.mockReturnValue('1.22.22\n');

    const result = verifyPackageManager({ packageManager: 'yarn', projectRoot });

    expect(result).toEqual({ ok: true, version: '1.22.22' });
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    const [binary, args, options] = mockExecFileSync.mock.calls[0];
    expect([binary, args]).toEqual(['yarn', ['--version']]);
    expect(options).toMatchObject({ cwd: projectRoot, timeout: 5000 });
  });

  it.each(['npm', 'yarn', 'pnpm', 'bun', 'deno'] as const)('runs %s --version once in the project root', packageManager => {
    mockExecFileSync.mockReturnValue('1.0.0\n');

    verifyPackageManager({ packageManager, projectRoot });

    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    const [binary, args, options] = mockExecFileSync.mock.calls[0];
    expect([binary, args]).toEqual([packageManager, ['--version']]);
    expect(options).toMatchObject({ cwd: projectRoot, timeout: 5000 });
  });

  it('reports a missing binary by name', () => {
    mockExecFileSync.mockImplementation(missingBinary);

    expect(verifyPackageManager({ packageManager: 'yarn', projectRoot })).toEqual({
      ok: false, reason: 'missing', detail: 'yarn was not found on PATH',
    });
  });

  it('reports other failures as failed', () => {
    mockExecFileSync.mockImplementation(() => {
      throw new Error('timed out');
    });

    expect(verifyPackageManager({ packageManager: 'pnpm', projectRoot })).toMatchObject({
      ok: false, reason: 'failed', detail: expect.stringContaining('timed out'),
    });
  });

  describe('declared packageManager version', () => {
    beforeEach(() => {
      fs.writeFileSync(path.join(projectRoot, 'package.json'), JSON.stringify({ packageManager: 'yarn@1.22.22+sha1.abc' }));
    });

    it('is a mismatch when the installed version differs and Corepack is absent', () => {
      mockExecFileSync.mockImplementation((binary: string) => {
        if (binary === 'corepack') return missingBinary();
        return '4.1.0\n';
      });

      expect(verifyPackageManager({ packageManager: 'yarn', projectRoot })).toMatchObject({
        ok: false, reason: 'version-mismatch', detail: expect.stringContaining('1.22.22'),
      });
      expect(mockExecFileSync.mock.calls.map(call => call[0])).toEqual(['yarn', 'corepack']);
    });

    it.each([
      ['yarn@4.1.0', '4.0.2', true],
      ['yarn@3.6.4', '4.0.2', false],
    ])('compares only the major version for declared %s against installed %s', (declared, installed, accepted) => {
      fs.writeFileSync(path.join(projectRoot, 'package.json'), JSON.stringify({ packageManager: declared }));
      mockExecFileSync.mockImplementation((binary: string) => (binary === 'corepack' ? missingBinary() : `${installed}\n`));

      const result = verifyPackageManager({ packageManager: 'yarn', projectRoot });

      expect(result.ok).toBe(accepted);
    });

    it('is accepted when Corepack is active', () => {
      mockExecFileSync.mockImplementation((binary: string) => (binary === 'corepack' ? '0.34.0\n' : '4.1.0\n'));

      expect(verifyPackageManager({ packageManager: 'yarn', projectRoot })).toEqual({ ok: true, version: '4.1.0' });
    });

    it('is accepted without checking Corepack when the versions match', () => {
      mockExecFileSync.mockReturnValue('1.22.22\n');

      expect(verifyPackageManager({ packageManager: 'yarn', projectRoot })).toEqual({ ok: true, version: '1.22.22' });
      expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    });
  });
});
