import * as fs from 'node:fs';
import * as path from 'node:path';
import { UI_SERVE_DEFAULT_PORT } from '../common/constant';
import { createTempDir } from '../common/testing/temp-dir';
import { detectPackageManager, type PackageManager } from '../common/utils/detect-repo-conventions';
import { resolveUiServe as resolveUiServeResult, type EnabledVerifyUiConfig, type ResolvedUiServe } from './resolve-ui-serve';

jest.mock('../common/utils/detect-repo-conventions', () => ({
  ...jest.requireActual<typeof import('../common/utils/detect-repo-conventions')>('../common/utils/detect-repo-conventions'),
  detectPackageManager: jest.fn(),
}));

const mockDetectPackageManager = jest.mocked(detectPackageManager);

const resolveUiServe = (verifyUi: EnabledVerifyUiConfig, repoDir: string): ResolvedUiServe => {
  const result = resolveUiServeResult(verifyUi, repoDir);
  if (!result.ok) throw new Error(result.reason);
  return result.value;
};

describe('resolveUiServe', () => {
  let repoDir: string;

  const writePackageJson = (scripts: Record<string, string>): void =>
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ scripts }));

  const givenPackageManager = (pm: PackageManager): void => {
    mockDetectPackageManager.mockReturnValue(pm);
  };

  const expectDetectedOnceFor = (dir: string): void => {
    expect(mockDetectPackageManager).toHaveBeenCalledTimes(1);
    expect(mockDetectPackageManager.mock.calls[0]).toEqual([dir]);
  };

  beforeEach(() => {
    repoDir = createTempDir('resolve-ui-serve');
    writePackageJson({ dev: 'vite' });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    mockDetectPackageManager.mockReset();
  });

  it('infers the yarn dev command, url and PORT env for verifyUi true', () => {
    givenPackageManager('yarn');

    const resolved = resolveUiServe(true, repoDir);

    expectDetectedOnceFor(repoDir);
    expect(resolved).toEqual({
      command: `yarn dev --port ${UI_SERVE_DEFAULT_PORT}`,
      port: UI_SERVE_DEFAULT_PORT,
      url: `http://127.0.0.1:${UI_SERVE_DEFAULT_PORT}`,
      env: { PORT: String(UI_SERVE_DEFAULT_PORT) },
    });
  });

  it.each([
    ['npm', 'npm run dev -- --port 47193'],
    ['pnpm', 'pnpm dev --port 47193'],
    ['bun', 'bun dev --port 47193'],
  ] as const)('infers the command for %s', (pm, expected) => {
    givenPackageManager(pm);

    const resolved = resolveUiServe(true, repoDir);

    expectDetectedOnceFor(repoDir);
    expect(resolved.command).toBe(expected);
  });

  it('uses the default port for an object without serve', () => {
    givenPackageManager('yarn');

    const resolved = resolveUiServe({ serve: undefined, scenarioTimeoutMs: 5 }, repoDir);

    expectDetectedOnceFor(repoDir);
    expect(resolved.port).toBe(UI_SERVE_DEFAULT_PORT);
  });

  it('uses serve.port in the inferred command when serve has no command', () => {
    givenPackageManager('yarn');

    const resolved = resolveUiServe({ serve: { port: 5555 } }, repoDir);

    expectDetectedOnceFor(repoDir);
    expect(resolved).toEqual({
      command: 'yarn dev --port 5555', port: 5555, url: 'http://127.0.0.1:5555', env: { PORT: '5555' },
    });
  });

  it('expands the pm and port placeholders in a configured command', () => {
    givenPackageManager('yarn');

    const resolved = resolveUiServe({ serve: { command: '${pm} dev:local --port ${port}', port: 5555 } }, repoDir);

    expectDetectedOnceFor(repoDir);
    expect(resolved).toEqual({
      command: 'yarn dev:local --port 5555', port: 5555, url: 'http://127.0.0.1:5555', env: { PORT: '5555' },
    });
  });

  it('rejects a bare {port} placeholder with a hint to use ${port}', () => {
    givenPackageManager('yarn');

    const result = resolveUiServeResult({ serve: { command: 'yarn dev --port {port}' } }, repoDir);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain('${port}');
    expect(mockDetectPackageManager.mock.calls).toHaveLength(0);
  });

  it('still expands ${port} in a configured command', () => {
    givenPackageManager('yarn');

    const result = resolveUiServeResult({ serve: { command: 'yarn dev --port ${port}' } }, repoDir);

    expect(mockDetectPackageManager).toHaveBeenCalledTimes(1);
    expect(mockDetectPackageManager.mock.calls[0]).toEqual([repoDir]);
    expect(result.ok && result.value.command).toBe(`yarn dev --port ${UI_SERVE_DEFAULT_PORT}`);
  });

  it('derives the url from a configured port', () => {
    givenPackageManager('yarn');

    const resolved = resolveUiServe({ serve: { command: 'x', port: 5555 } }, repoDir);

    expectDetectedOnceFor(repoDir);
    expect(resolved.url).toBe('http://127.0.0.1:5555');
  });

  it('keeps an explicit url and takes the port from it', () => {
    givenPackageManager('yarn');

    const resolved = resolveUiServe({ serve: { command: 'x', url: 'http://localhost:9000' } }, repoDir);

    expectDetectedOnceFor(repoDir);
    expect(resolved).toMatchObject({ port: 9000, url: 'http://localhost:9000' });
  });

  it('fails with guidance when package.json has no dev script', () => {
    givenPackageManager('yarn');
    writePackageJson({});

    const result = resolveUiServeResult(true, repoDir);

    expectDetectedOnceFor(repoDir);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain('add a dev script or set stages.review.verifyUi.serve.command');
  });

  it('fails with guidance when package.json is missing', () => {
    givenPackageManager('yarn');
    fs.rmSync(path.join(repoDir, 'package.json'));

    const result = resolveUiServeResult(true, repoDir);

    expectDetectedOnceFor(repoDir);
    expect(!result.ok && result.reason).toContain('add a dev script');
  });

  it('keeps the default port out of well-known ranges', () => {
    expect(UI_SERVE_DEFAULT_PORT).toBeGreaterThan(10_000);
    expect(UI_SERVE_DEFAULT_PORT).toBeLessThan(49_152);
    expect([3000, 3001, 4173, 4200, 5000, 5173, 8000, 8080, 8888]).not.toContain(UI_SERVE_DEFAULT_PORT);
  });
});
