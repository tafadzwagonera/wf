import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

describe('issue-review discussion menu smoke test', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('cleans up its harness when the PTY scenario fails', () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'review-menu-spec-'));
    const existingHarnesses = new Set(
      fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('wf-review-discuss-')),
    );
    const preloadPath = path.join(tempRoot, 'stub-pty-driver.cjs');
    const invocationsPath = path.join(tempRoot, 'invocations.json');
    fs.writeFileSync(preloadPath, `
      const fs = require('node:fs');
      const childProcess = require('node:child_process');
      const originalSpawnSync = childProcess.spawnSync;
      childProcess.spawnSync = (command, args, options) => {
        if (command !== 'python3') return originalSpawnSync(command, args, options);
        const scenarioPath = args[args.length - 1];
        const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8'));
        const invocations = fs.existsSync(${JSON.stringify(invocationsPath)})
          ? JSON.parse(fs.readFileSync(${JSON.stringify(invocationsPath)}, 'utf8')) : [];
        invocations.push({ command, args });
        fs.writeFileSync(${JSON.stringify(invocationsPath)}, JSON.stringify(invocations));
        fs.writeFileSync(scenario.resultPath, JSON.stringify({ exitCode: 1, timedOut: false, failure: 'forced failure', marks: {} }));
        fs.writeFileSync(scenario.outputPath, 'forced failure');
        return { status: 0, stdout: '', stderr: '' };
      };
    `);
    try {
      const result = spawnSync(process.execPath, [
        '-r', path.join(process.cwd(), 'node_modules/ts-node/register'),
        '-r', path.join(process.cwd(), 'node_modules/tsconfig-paths/register'), '-r', preloadPath,
        path.join(process.cwd(), 'test/manual/issue-review-discuss-menu.smoke.ts'),
      ], {
        cwd: tempRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          WF_SKIP_CLI_VERSION_CHECK: '1',
          TS_NODE_PROJECT: path.join(process.cwd(), 'tsconfig.json'),
        },
      });

      expect(result.status).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain('discussion menu flow');
      expect(fs.existsSync(invocationsPath)).toBe(true);
      const invocations = JSON.parse(fs.readFileSync(invocationsPath, 'utf8'));
      expect(invocations).toHaveLength(1);
      expect(invocations[0].command).toBe('python3');
      expect(invocations[0].args[1]).toContain('pty-driver.py');
      const remainingHarnesses = fs.readdirSync(os.tmpdir())
        .filter(name => name.startsWith('wf-review-discuss-'));
      expect(remainingHarnesses.filter(name => !existingHarnesses.has(name))).toHaveLength(0);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
