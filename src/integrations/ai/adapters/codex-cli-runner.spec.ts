import { EventEmitter } from 'events';
import { Readable, Writable } from 'stream';
import {
  assertCodexCliAvailable, buildCodexCliArgs, buildCodexStdinPrompt, buildInactivityTimeoutMessage,
  buildTimeoutMessage, extractCodexErrorMessages, parseCodexCliVersion, spawnCodex, type CodexCliMessage,
} from './codex-cli-runner';
import { execSync, spawn } from 'node:child_process';
import { restoreEnv, withEnv } from '../../../common/testing/env';

jest.mock('node:child_process', () => ({
  ...jest.requireActual('node:child_process'),
  execSync: jest.fn(),
  spawn: jest.fn(),
}));

jest.mock('../../../common/logger/log-file-writer', () => ({
  ...jest.requireActual('../../../common/logger/log-file-writer'),
  appendToLogFile: jest.fn(),
}));

jest.mock('../../../common/utils/live-child-registry', () => ({ trackLiveChild: jest.fn() }));

const { trackLiveChild: mockTrackLiveChild }: { trackLiveChild: jest.Mock }
  = jest.requireMock('../../../common/utils/live-child-registry');
const { appendToLogFile: mockAppendToLogFile }: { appendToLogFile: jest.Mock }
  = jest.requireMock('../../../common/logger/log-file-writer');
const mockExecSync = execSync as jest.MockedFunction<typeof execSync>;
const mockSpawn = spawn as jest.MockedFunction<typeof spawn>;

const createMockCodexProcess = () => {
  const stdout = new Readable({ read() {} });
  const stderr = new Readable({ read() {} });
  const stdinChunks: string[] = [];
  const stdin = new Writable({
    write(chunk, _enc, cb) {
      stdinChunks.push(chunk.toString());
      cb();
    },
  });
  return Object.assign(new EventEmitter(), {
    stdout,
    stderr,
    stdin,
    stdinChunks,
    pid: 5678,
    killed: false,
    kill: jest.fn(function (this: { killed: boolean }) {
      this.killed = true;
      stdout.push(null);
    }),
  });
};

describe('codex-cli-runner', () => {
  beforeEach(() => withEnv({ WF_SKIP_CLI_VERSION_CHECK: undefined }));

  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
    mockExecSync.mockReset();
  });

  describe('buildCodexStdinPrompt', () => {
    it('returns base prompt when no screenshots provided', () => {
      const result = buildCodexStdinPrompt({ prompt: 'implement this' });
      expect(result).toBe('implement this');
    });

    it('returns base prompt when screenshots array is empty', () => {
      const result = buildCodexStdinPrompt({ prompt: 'implement this', screenshots: [] });
      expect(result).toBe('implement this');
    });

    it('appends screenshot paths when screenshots are present', () => {
      const result = buildCodexStdinPrompt({
        prompt: 'implement this',
        screenshots: [
          { path: '/tmp/a.png', mediaType: 'image/png', base64: 'x' },
          { path: '/tmp/b.jpg', mediaType: 'image/jpeg', base64: 'y' },
        ],
      });
      expect(result).toContain('Design screenshots (accessible via filesystem):');
      expect(result).toContain('- /tmp/a.png');
      expect(result).toContain('- /tmp/b.jpg');
      expect(result).toContain('Open every screenshot listed above');
      expect(result.indexOf('implement this')).toBeLessThan(result.indexOf('Design screenshots'));
    });
  });

  describe('buildCodexCliArgs', () => {
    it('includes --json for new sessions', () => {
      const args = buildCodexCliArgs({
        prompt: 'test',
        model: 'gpt-5.4-mini',
        cwd: '/repo',
      });

      expect(args).toContain('exec');
      expect(args).toContain('--json');
    });

    it('builds resumed sessions with supported Codex exec resume flags', () => {
      const args = buildCodexCliArgs({
        prompt: 'test',
        model: 'gpt-5.4-mini',
        cwd: '/repo',
        sessionId: 'sess-123',
      });

      expect(args).toEqual(['exec', '--json', 'resume', 'sess-123', '--model', 'gpt-5.4-mini']);
    });

    it('includes model when specified', () => {
      const args = buildCodexCliArgs({
        prompt: 'test',
        model: 'gpt-5.4-mini',
        cwd: '/repo',
      });

      expect(args).toContain('--model');
      expect(args).toContain('gpt-5.4-mini');
    });

    it('includes the output schema path for structured responses', () => {
      const args = buildCodexCliArgs({
        prompt: 'test', model: 'gpt-5.4-mini', cwd: '/repo', outputSchemaPath: '/tmp/schema.json',
      });
      expect(args).toContain('--output-schema');
      expect(args).toContain('/tmp/schema.json');
    });

    it('includes the output schema path when resuming', () => {
      const args = buildCodexCliArgs({
        prompt: 'test', model: 'gpt-5.4-mini', cwd: '/repo', sessionId: 'session-1',
        outputSchemaPath: '/tmp/schema.json',
      });
      expect(args).toEqual(expect.arrayContaining(['resume', 'session-1', '--output-schema', '/tmp/schema.json']));
    });

    it('includes --sandbox workspace-write when permissionMode is full-auto', () => {
      const args = buildCodexCliArgs({
        prompt: 'test',
        model: 'gpt-5.4-mini',
        cwd: '/repo',
        permissionMode: 'full-auto',
      });

      const sandboxIndex = args.indexOf('--sandbox');
      expect(sandboxIndex).toBeGreaterThan(-1);
      expect(args[sandboxIndex + 1]).toBe('workspace-write');
      expect(args).not.toContain('--full-auto');
    });

    it.each([
      ['a new session', undefined],
      ['a resumed session', 'session-1'],
    ])('appends the config overrides for %s', (_label, sessionId) => {
      const configOverrides = ['-c', 'agents.wf_investigator.description="d"'];
      const args = buildCodexCliArgs({
        prompt: 'test', model: 'gpt-5.4-mini', cwd: '/repo', sessionId, configOverrides,
      });

      const idx = args.indexOf('-c');
      expect(idx).toBeGreaterThan(-1);
      expect(args.slice(idx, idx + 2)).toStrictEqual(configOverrides);
    });

    it('omits auto-approval flags when permissionMode is not set', () => {
      const args = buildCodexCliArgs({
        prompt: 'test',
        model: 'gpt-5.4-mini',
        cwd: '/repo',
      });

      expect(args).not.toContain('--full-auto');
      expect(args).not.toContain('--sandbox');
    });
  });

  describe('assertCodexCliAvailable', () => {
    it('does not throw when codex is available and version matches', () => {
      mockExecSync
        .mockReturnValueOnce(Buffer.from('/usr/local/bin/codex'))
        .mockReturnValueOnce('codex-cli 0.164.0' as any);
      expect(() => assertCodexCliAvailable()).not.toThrow();
      expect(mockExecSync).toHaveBeenCalledTimes(2);
      expect(mockExecSync.mock.calls[1][0]).toBe('codex --version');
    });

    it('throws with the 0.147 floor when the installed minor version is 0.146.9', () => {
      mockExecSync
        .mockReturnValueOnce(Buffer.from('/usr/local/bin/codex'))
        .mockReturnValueOnce('codex-cli 0.146.9' as any);
      expect(() => assertCodexCliAvailable()).toThrow(/>=0\.147/);
      expect(mockExecSync).toHaveBeenCalledTimes(2);
      expect(mockExecSync.mock.calls[1][0]).toBe('codex --version');
    });

    it('does not throw when the installed version is exactly 0.147.0', () => {
      mockExecSync
        .mockReturnValueOnce(Buffer.from('/usr/local/bin/codex'))
        .mockReturnValueOnce('codex-cli 0.147.0' as any);
      expect(() => assertCodexCliAvailable()).not.toThrow();
      expect(mockExecSync).toHaveBeenCalledTimes(2);
      expect(mockExecSync.mock.calls[1][0]).toBe('codex --version');
    });

    it('looks up the lowercase codex binary so case-sensitive filesystems find it', () => {
      mockExecSync
        .mockReturnValueOnce(Buffer.from('/usr/local/bin/codex'))
        .mockReturnValueOnce('codex-cli 0.164.0' as any);
      assertCodexCliAvailable();
      expect(mockExecSync).toHaveBeenCalled();
      expect(mockExecSync.mock.calls[0][0]).toBe('command -v codex');
    });

    it('throws with install instructions when codex is missing', () => {
      mockExecSync.mockImplementation(() => {
        throw new Error('not found');
      });
      expect(() => assertCodexCliAvailable()).toThrow(/Codex CLI is not installed/);
      expect(() => assertCodexCliAvailable()).toThrow(/github\.com\/openai\/codex/);
    });

    it('throws when the installed major version does not match', () => {
      mockExecSync
        .mockReturnValueOnce(Buffer.from('/usr/local/bin/codex'))
        .mockReturnValueOnce('codex-cli 1.0.0' as any);
      expect(() => assertCodexCliAvailable()).toThrow(/Incompatible Codex CLI version 1\.0\.0/);
    });

    it('throws when the installed minor version is too old', () => {
      mockExecSync
        .mockReturnValueOnce(Buffer.from('/usr/local/bin/codex'))
        .mockReturnValueOnce('codex-cli 0.100.0' as any);
      expect(() => assertCodexCliAvailable()).toThrow(/0\.100\.0 is too old/);
    });

    it('does not throw when the installed minor version is newer than the minimum', () => {
      mockExecSync
        .mockReturnValueOnce(Buffer.from('/usr/local/bin/codex'))
        .mockReturnValueOnce('codex-cli 0.200.0' as any);
      expect(() => assertCodexCliAvailable()).not.toThrow();
    });

    it('throws when the version output is unrecognisable', () => {
      mockExecSync.mockReturnValueOnce(Buffer.from('/usr/local/bin/codex')).mockReturnValueOnce('unknown' as any);
      expect(() => assertCodexCliAvailable()).toThrow(/Unrecognised Codex CLI version format/);
    });

    it('skips version check when WF_SKIP_CLI_VERSION_CHECK=1', () => {
      withEnv({ WF_SKIP_CLI_VERSION_CHECK: '1' });
      mockExecSync.mockReturnValueOnce(Buffer.from('/usr/local/bin/codex'));
      expect(() => assertCodexCliAvailable()).not.toThrow();
      expect(mockExecSync).toHaveBeenCalledTimes(1);
    });
  });

  describe('parseCodexCliVersion', () => {
    it('parses the full codex --version output', () => {
      expect(parseCodexCliVersion('codex-cli 0.142.5')).toEqual({ major: 0, minor: 142, patch: 5 });
    });

    it('returns null for non-version strings', () => {
      expect(parseCodexCliVersion('unknown')).toBeNull();
      expect(parseCodexCliVersion('')).toBeNull();
    });

    it('handles leading and trailing whitespace', () => {
      expect(parseCodexCliVersion('  codex-cli 0.142.5  ')).toEqual({ major: 0, minor: 142, patch: 5 });
    });
  });

  describe('extractCodexErrorMessages', () => {
    it('extracts a plain ERROR line', () => {
      expect(extractCodexErrorMessages('ERROR: something broke')).toBe('something broke');
    });

    it('returns full stderr when no ERROR lines found', () => {
      const stderr = 'warning: some noise\nother output';
      expect(extractCodexErrorMessages(stderr)).toBe(stderr);
    });

    it('deduplicates multiple ERROR lines', () => {
      const stderr = 'ERROR: auth failed\ninfo: ignored\nERROR: auth failed\nERROR: timeout';
      expect(extractCodexErrorMessages(stderr)).toBe('auth failed; timeout');
    });

    it('parses JSON error payloads', () => {
      const json = JSON.stringify({ error: { message: 'rate limit exceeded' } });
      expect(extractCodexErrorMessages(`ERROR: ${json}`)).toBe('rate limit exceeded');
    });

    it('falls back to raw text when JSON lacks error.message', () => {
      const json = JSON.stringify({ status: 500 });
      expect(extractCodexErrorMessages(`ERROR: ${json}`)).toBe(json);
    });

    it('returns empty string for empty stderr', () => {
      expect(extractCodexErrorMessages('')).toBe('');
    });
  });

  describe('buildTimeoutMessage', () => {
    it('produces an error message with the timeout in seconds', () => {
      const msg = buildTimeoutMessage(600_000);
      expect(msg.type).toBe('error');
      expect(msg.subtype).toBe('timeout');
      expect(msg.is_error).toBe(true);
      expect(msg.result).toContain('600s');
    });

    it('rounds fractional seconds', () => {
      const msg = buildTimeoutMessage(90_500);
      expect(msg.result).toContain('91s');
    });
  });

  describe('buildInactivityTimeoutMessage', () => {
    it('produces an inactivity_timeout subtype with the timeout in seconds', () => {
      const msg = buildInactivityTimeoutMessage(120_000);
      expect(msg.type).toBe('error');
      expect(msg.subtype).toBe('inactivity_timeout');
      expect(msg.is_error).toBe(true);
      expect(msg.result).toContain('120s');
      expect(msg.result).toContain('inactivity');
    });

    it('rounds fractional seconds', () => {
      const msg = buildInactivityTimeoutMessage(90_500);
      expect(msg.result).toContain('91s');
    });
  });

  describe('spawnCodex', () => {
    // The runner signals the child's process group. The mock child's pid is fictional, so a
    // real process.kill would signal an unrelated group on the host machine.
    let mockProcessKill: jest.SpyInstance;

    beforeEach(() => {
      mockProcessKill = jest.spyOn(process, 'kill').mockImplementation(() => true);
    });

    afterEach(() => {
      mockProcessKill.mockRestore();
      mockSpawn.mockReset();
    });

    it('spawns the child detached so it leads its own process group', async () => {
      const child = createMockCodexProcess();
      mockSpawn.mockReturnValue(child as never);

      const gen = spawnCodex(['exec'], '/repo', 'test');
      child.stdout.push(null);
      for await (const _msg of gen) {
        // drain
      }

      expect(mockSpawn).toHaveBeenCalledWith(
        'codex',
        expect.any(Array),
        expect.objectContaining({ detached: true })
      );
    });

    it('registers the spawned child so it is killed when wf exits', async () => {
      const child = createMockCodexProcess();
      mockSpawn.mockReturnValue(child as never);

      const gen = spawnCodex(['exec'], '/repo', 'test');
      child.stdout.push(null);
      for await (const _msg of gen) {
        // drain
      }

      expect(mockTrackLiveChild.mock.calls).toContainEqual([child]);
    });

    it('writes the prompt to stdin and ends it', async () => {
      const child = createMockCodexProcess();
      mockSpawn.mockReturnValue(child as never);

      const gen = spawnCodex(['exec'], '/repo', 'test prompt');
      child.stdout.push(null);
      for await (const _msg of gen) {
        // drain
      }

      expect(mockSpawn.mock.calls).toHaveLength(1);
      expect(child.stdinChunks).toEqual(['test prompt']);
      expect(child.stdin.writableEnded).toBe(true);
    });

    it('leaves stdin untouched when there is no prompt', async () => {
      const child = createMockCodexProcess();
      mockSpawn.mockReturnValue(child as never);

      const gen = spawnCodex(['exec'], '/repo', '');
      child.stdout.push(null);
      for await (const _msg of gen) {
        // drain
      }

      expect(mockSpawn.mock.calls).toHaveLength(1);
      expect(child.stdinChunks).toEqual([]);
      expect(child.stdin.writableEnded).toBe(false);
    });

    it('marks the child env as a wf-managed session so interactive-only hooks can skip', async () => {
      const child = createMockCodexProcess();
      mockSpawn.mockReturnValue(child as never);

      const gen = spawnCodex(['exec'], '/repo', 'test');
      child.stdout.push(null);
      for await (const _msg of gen) {
        // drain
      }

      expect(mockSpawn).toHaveBeenCalledWith(
        'codex',
        expect.any(Array),
        expect.objectContaining({ env: expect.objectContaining({ WF_MANAGED_SESSION: '1' }) })
      );
    });

    it('keeps the wf-managed session marker when caller env overrides are supplied', async () => {
      const child = createMockCodexProcess();
      mockSpawn.mockReturnValue(child as never);

      const gen = spawnCodex(['exec'], '/repo', 'test', { CODEX_HOME: '/custom' });
      child.stdout.push(null);
      for await (const _msg of gen) {
        // drain
      }

      expect(mockSpawn).toHaveBeenCalledWith(
        'codex',
        expect.any(Array),
        expect.objectContaining({
          env: expect.objectContaining({ WF_MANAGED_SESSION: '1', CODEX_HOME: '/custom' }),
        })
      );
    });

    it('strips OPENAI_API_KEY from the spawned child env so headless mode bills the authenticated account', async () => {
      withEnv({ OPENAI_API_KEY: 'sk-openai-leaked' });
      const child = createMockCodexProcess();
      mockSpawn.mockReturnValue(child as never);

      const gen = spawnCodex(['exec'], '/repo', 'test');
      child.stdout.push(null);
      for await (const _msg of gen) {
        // drain
      }

      const spawnEnv: Record<string, string> = mockSpawn.mock.calls[0][2].env as Record<string, string>;
      expect(spawnEnv.OPENAI_API_KEY).toBeUndefined();
    });

    it('prepends the git shim dir to PATH in the spawned child env', async () => {
      const child = createMockCodexProcess();
      mockSpawn.mockReturnValue(child as never);

      const gen = spawnCodex(['exec'], '/repo', 'test');
      child.stdout.push(null);
      for await (const _msg of gen) {
        // drain
      }

      const spawnEnv: Record<string, string> = mockSpawn.mock.calls[0][2].env as Record<string, string>;
      expect(spawnEnv.PATH).toMatch(/bootstrap\/git-shim/);
    });

    it('kills the whole process group so verification subprocesses cannot outlive the run', async () => {
      const child = createMockCodexProcess();
      mockSpawn.mockReturnValue(child as never);

      const gen = spawnCodex(['exec'], '/repo', 'test', undefined, 100);
      child.stdout.push('{"type":"item.completed"}\n');
      for await (const _msg of gen) {
        // drain until the wall-clock kill fires
      }

      expect(mockProcessKill).toHaveBeenCalledWith(-child.pid, 'SIGTERM');
    });

    const agentMessageLine = (): string =>
      `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'no edits' } })}\n`;
    const commandCompletedLine = (): string =>
      `${JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'true', exit_code: 0 } })}\n`;

    it('aborts as stalled after ten consecutive agent messages with no command activity', async () => {
      const child = createMockCodexProcess();
      mockSpawn.mockReturnValue(child as never);

      const gen = spawnCodex(['exec'], '/repo', 'test', undefined, 2000);
      for (let i = 0; i < 10; i++) child.stdout.push(agentMessageLine());
      const messages: CodexCliMessage[] = [];
      for await (const msg of gen) messages.push(msg);

      expect(messages.at(-1)).toMatchObject({ type: 'error', subtype: 'no_progress', is_error: true });
      expect(mockProcessKill).toHaveBeenCalledWith(-child.pid, 'SIGTERM');
    });

    it('does not abort when command activity interleaves the agent messages', async () => {
      const child = createMockCodexProcess();
      mockSpawn.mockReturnValue(child as never);

      const gen = spawnCodex(['exec'], '/repo', 'test', undefined, 2000);
      for (let i = 0; i < 9; i++) child.stdout.push(agentMessageLine());
      child.stdout.push(commandCompletedLine());
      for (let i = 0; i < 9; i++) child.stdout.push(agentMessageLine());
      child.stdout.push(null);
      const messages: CodexCliMessage[] = [];
      for await (const msg of gen) messages.push(msg);

      expect(messages.filter(m => m.subtype === 'no_progress')).toEqual([]);
      expect(messages).toHaveLength(19);
    });

    it('lets the inactivity timeout fire while only agent messages arrive', async () => {
      const child = createMockCodexProcess();
      mockSpawn.mockReturnValue(child as never);

      const gen = spawnCodex(['exec'], '/repo', 'test', undefined, 0, 120);
      let pushes = 0;
      const pump = setInterval(() => {
        if (!child.killed && pushes < 20) {
          child.stdout.push(agentMessageLine());
          pushes++;
        }
      }, 50);
      const messages: CodexCliMessage[] = [];
      for await (const msg of gen) messages.push(msg);
      clearInterval(pump);

      expect(messages.at(-1)).toMatchObject({ type: 'error', subtype: 'inactivity_timeout' });
      expect(messages.length).toBeLessThan(6);
    });

    describe('cli run logging', () => {
      const loggedMessages = (): string[] => mockAppendToLogFile.mock.calls.map(call => call[1]);

      beforeEach(() => {
        mockAppendToLogFile.mockClear();
      });

      afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
      });

      it('logs cli.spawn with the timeouts and a cli.exit with the same run id', async () => {
        const child = createMockCodexProcess();
        mockSpawn.mockReturnValue(child as never);

        const gen = spawnCodex(['exec'], '/repo', 'p', undefined, 900000, 120000);
        child.stdout.push(`${JSON.stringify({ type: 'turn.completed' })}\n`);
        child.stdout.push(null);
        for await (const _msg of gen) {
          // drain
        }
        child.emit('exit', 0, null);

        expect(mockAppendToLogFile).toHaveBeenCalled();
        const spawnLine = loggedMessages().find(m => m.startsWith('cli.spawn'));
        const exitLine = loggedMessages().find(m => m.startsWith('cli.exit'));
        expect(spawnLine).toMatch(/^cli\.spawn run=\w+ bin=codex .*wallClockMs=900000 inactivityMs=120000/);
        expect(exitLine).toMatch(/^cli\.exit run=\w+ code=0 signal=null elapsedMs=\d+$/);
        expect(spawnLine?.match(/run=(\w+)/)?.[1]).toBe(exitLine?.match(/run=(\w+)/)?.[1]);
        const cliCalls = mockAppendToLogFile.mock.calls.filter(call => /^cli\.(spawn|exit) /.test(call[1]));
        expect(cliCalls).toHaveLength(2);
        for (const call of cliCalls) expect(call[2]).toBe('codex-cli');
      });

      it('reports a codex spawn failure instead of throwing unhandled', async () => {
        const child = createMockCodexProcess();
        mockSpawn.mockReturnValue(child as never);

        const gen = spawnCodex(['exec'], '/repo', 'p', undefined, 900000, 120000);
        const drained = (async () => {
          for await (const _msg of gen) {
            // drain
          }
        })();
        const assertion = expect(drained).rejects.toMatchObject({
          name: 'AiProviderError',
          category: 'stall',
          message: expect.stringMatching(/Codex CLI finished without returning a result: failed to start: spawn codex ENOENT/),
          details: expect.objectContaining({ subtype: 'spawn_error', code: 'ENOENT' }),
        });
        await new Promise(resolve => setImmediate(resolve));
        child.emit('error', Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }));
        child.emit('exit', -2, null);
        child.stdout.push(null);
        await assertion;

        expect(mockAppendToLogFile).toHaveBeenCalled();
        const spawnLine = loggedMessages().find(m => m.startsWith('cli.spawn '));
        const errorLines = loggedMessages().filter(m => m.startsWith('cli.spawn_error '));
        expect(errorLines).toHaveLength(1);
        expect(errorLines[0]).toContain('ENOENT');
        expect(/run=(\w+)/.exec(errorLines[0])?.[1]).toBe(/run=(\w+)/.exec(spawnLine ?? '')?.[1]);
        const cliCalls = mockAppendToLogFile.mock.calls.filter(call => /^cli\.(spawn|exit|spawn_error) /.test(call[1]));
        expect(cliCalls).toHaveLength(3);
        for (const call of cliCalls) expect(call[2]).toBe('codex-cli');
      });

      it('logs cli.exit only once the child emits exit, not when the stream drains', async () => {
        const child = createMockCodexProcess();
        mockSpawn.mockReturnValue(child as never);

        const gen = spawnCodex(['exec'], '/repo', 'p', undefined, 900000, 120000);
        child.stdout.push(`${JSON.stringify({ type: 'turn.completed' })}\n`);
        child.stdout.push(null);
        for await (const _msg of gen) {
          // drain
        }
        const exitLinesBefore = loggedMessages().filter(m => m.startsWith('cli.exit'));
        child.emit('exit', null, 'SIGTERM');
        const exitLinesAfter = loggedMessages().filter(m => m.startsWith('cli.exit'));

        expect(exitLinesBefore).toHaveLength(0);
        expect(exitLinesAfter).toHaveLength(1);
        expect(exitLinesAfter[0]).toMatch(/^cli\.exit run=\w+ code=null signal=SIGTERM/);
      });

      it('terminates a silent child after the inactivity limit and still logs cli.exit', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
        const child = createMockCodexProcess();
        mockSpawn.mockReturnValue(child as never);

        const gen = spawnCodex(['exec'], '/repo', 'p', undefined, 900000, 120000);
        const firstMessage = gen.next();
        await jest.advanceTimersByTimeAsync(120000);
        const terminationMessage = await firstMessage;
        for await (const _msg of gen) {
          // drain
        }

        child.emit('exit', null, 'SIGTERM');

        expect(terminationMessage.value).toMatchObject({ type: 'error', subtype: 'inactivity_timeout' });
        expect(mockProcessKill.mock.calls).toContainEqual([-child.pid, 'SIGTERM']);
        expect(loggedMessages().some(m => /^cli\.exit run=\w+ code=null signal=SIGTERM/.test(m))).toBe(true);
      });
    });
  });
});
