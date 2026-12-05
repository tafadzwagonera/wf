import { CliPresenter } from './cli-presenter.service';
import { ConsolaService } from './consola.service';
import { Test } from '@nestjs/testing';
import * as path from 'node:path';
import chalk from 'chalk';
import { getWfLogDir } from '../utils/wf-paths';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';

describe('CliPresenter integration', () => {
  const timestamp = '2026-12-05T12:34:56.000Z';
  let mockOutput: jest.SpyInstance;
  let mockError: jest.SpyInstance;
  let mockExists: jest.SpyInstance;
  let mockAppend: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date(timestamp));
    mockOutput = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mockError = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    jest.spyOn(console, 'log').mockImplementation(message => {
      process.stdout.write(String(message) + '\n');
    });
    mockExists = jest.spyOn(require('fs'), 'existsSync').mockReturnValue(true);
    mockAppend = jest.spyOn(require('fs'), 'appendFileSync').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const makePresenter = async (forceColor: boolean): Promise<CliPresenter> => {
    const previousNoColor = process.env.NO_COLOR;
    const previousForceColor = process.env.FORCE_COLOR;
    if (forceColor) {
      delete process.env.NO_COLOR;
      process.env.FORCE_COLOR = '1';
    } else {
      process.env.NO_COLOR = '1';
      delete process.env.FORCE_COLOR;
    }
    let Presenter = CliPresenter;
    let Service = ConsolaService;
    try {
      jest.isolateModules(() => {
        Presenter = require('./cli-presenter.service').CliPresenter;
        Service = require('./consola.service').ConsolaService;
      });
    } finally {
      if (previousNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = previousNoColor;
      if (previousForceColor === undefined) delete process.env.FORCE_COLOR;
      else process.env.FORCE_COLOR = previousForceColor;
    }
    const module = await Test.createTestingModule({ providers: [Presenter, Service] }).compile();
    mockOutput.mockClear();
    mockError.mockClear();
    mockExists.mockClear();
    mockAppend.mockClear();
    return module.get(Presenter);
  };

  const expectOutput = (chunks: string[], entries: string[]): void => {
    const directory = getWfLogDir();
    expect(mockOutput.mock.calls.map(call => call[0])).toEqual(chunks.map(chunk => chunk + '\n'));
    expect(mockError.mock.calls).toEqual([]);
    expect(mockExists.mock.calls).toEqual(entries.map(() => [directory]));
    expect(mockAppend.mock.calls).toEqual(entries.map(entry => [
      path.join(directory, 'agent-2026-12-05.log'), `${timestamp} ${entry}\n`,
    ]));
    expect(Date.now()).toBe(Date.parse(timestamp));
  };

  it('prints a heading without an icon through the real service', async () => {
    const presenter = await makePresenter(false);
    presenter.heading('Overview');
    expectOutput(['Overview'], ['[INFO] [presenter] Overview']);
  });

  it('logs displayed stage, progress, warning, and detail lines', async () => {
    const presenter = await makePresenter(false);
    presenter.stageHeader(2, 'Generate Implementation Plan');
    presenter.progress('Correlated prior plans (shop-v1.1):');
    presenter.outcome('warning', 'Plan quality violations persisted after retry');
    presenter.detail('Saved to', '/tmp/plan.json');
    expectOutput([
      '\n🤖 STAGE 2: Generate Implementation Plan', 'Correlated prior plans (shop-v1.1):',
      '⚠ Plan quality violations persisted after retry', '  Saved to: /tmp/plan.json',
    ], [
      '[INFO] [presenter] ', '[INFO] [presenter] 🤖 STAGE 2: Generate Implementation Plan',
      '[INFO] [presenter] Correlated prior plans (shop-v1.1):',
      '[WARN] [presenter] ⚠ Plan quality violations persisted after retry', '[INFO] [presenter]   Saved to: /tmp/plan.json',
    ]);
  });

  it.each([false, true])('preserves existing bytes with forced color %s', async forceColor => {
    const presenter = await makePresenter(forceColor);
    const palette = new chalk.Instance({ level: forceColor ? 1 : 0 });
    presenter.stageHeader(2, 'Plan');
    presenter.separator();
    presenter.progress('Working');
    presenter.outcome('success', 'Done');
    presenter.outcome('warning', 'Wait');
    presenter.outcome('skip', 'Skipped');
    presenter.outcome('error', 'Failed');
    presenter.detail('Key', 'Value');
    presenter.summaryBlock([{ label: 'Next', value: 'Run' }]);
    expectOutput([
      palette.bold.yellow('\n🤖 STAGE 2: Plan'), palette.gray('─'.repeat(70)), palette.gray('Working'),
      palette.green('✔ Done'), palette.yellow('⚠ Wait'), palette.yellow('↷ Skipped'), palette.red('✖ Failed'),
      palette.bold('  Key:') + ' ' + palette.cyan('Value'), palette.bold('  Next:') + ' ' + palette.cyan('Run'),
    ], [
      '[INFO] [presenter] ', '[INFO] [presenter] 🤖 STAGE 2: Plan', '[INFO] [presenter] ' + '─'.repeat(70),
      '[INFO] [presenter] Working', '[INFO] [presenter] ✔ Done', '[WARN] [presenter] ⚠ Wait',
      '[INFO] [presenter] ↷ Skipped', '[ERROR] [presenter] ✖ Failed', '[INFO] [presenter]   Key: Value',
      '[INFO] [presenter]   Next: Run',
    ]);
    const originalLogEntries = [
      '[INFO] [presenter] STAGE 2: Plan', '[INFO] [presenter] Working', '[INFO] [presenter] ✔ Done',
      '[WARN] [presenter] ⚠ Wait', '[INFO] [presenter] ↷ Skipped', '[ERROR] [presenter] ✖ Failed',
      '[INFO] [presenter] Key: Value', '[INFO] [presenter] Next: Run',
    ];
    const currentEntries = mockAppend.mock.calls
      .map((call: unknown[]) => String(call[1]).slice(timestamp.length + 1, -1));
    const comparableEntries = currentEntries
      .filter((entry: string) => entry !== '[INFO] [presenter] ' && !entry.includes('─'))
      .map((entry: string) => entry.replace('] 🤖 STAGE', '] STAGE').replace(']   ', '] '));
    expect(comparableEntries).toEqual(originalLogEntries);
  });

  it('renders new methods, overrides, empty and multiline values', async () => {
    const presenter = await makePresenter(false);
    presenter.heading('Title', '★');
    presenter.section('Section');
    presenter.list('Items', ['one', 'two'], { bullet: '-' });
    presenter.list('Empty', []);
    presenter.blank();
    presenter.note('warning', 'Caution', 4);
    presenter.tagged('job', 'info', 'Ready', 'custom');
    presenter.savedTo('Saved', '/tmp/a');
    presenter.printValue('first\nsecond');
    presenter.printValue('');
    presenter.outcome('info', 'News');
    presenter.stageHeader(1, 'Fetch', { icon: '★', context: 'custom' });
    expectOutput([
      '★ Title', 'Section', 'Items', '  - one', '  - two', 'Empty', '', '    Caution', '[job] Ready',
      '  Saved: /tmp/a', 'first\nsecond', '', 'ℹ News', '\n★ STAGE 1: Fetch',
    ], [
      '[INFO] [presenter] ★ Title', '[INFO] [presenter] Section', '[INFO] [presenter] Items',
      '[INFO] [presenter]   - one', '[INFO] [presenter]   - two', '[INFO] [presenter] Empty',
      '[INFO] [presenter] ', '[WARN] [presenter]     Caution', '[INFO] [custom] [job] Ready',
      '[INFO] [presenter]   Saved: /tmp/a', '[INFO] [presenter] first', '[INFO] [presenter] second',
      '[INFO] [presenter] ', '[INFO] [presenter] ℹ News', '[INFO] [custom] ', '[INFO] [custom] ★ STAGE 1: Fetch',
    ]);
  });

  it('suppresses both streams and logging in silent mode', async () => {
    const presenter = await makePresenter(false);
    presenter.stageHeader(1, 'Hidden', { silent: true });
    presenter.list('Hidden', ['item'], { silent: true });
    presenter.blank({ silent: true });
    presenter.outcome('info', 'Hidden', { silent: true });
    presenter.printValue('Hidden', { silent: true });
    expectOutput([], []);
  });
});

describe('CliPresenter color environment', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['disabled by zero', '0', undefined, 0],
    ['disabled by false', 'false', undefined, 0],
    ['forced on', '1', undefined, 1],
    ['disabled by NO_COLOR', undefined, '1', 0],
    ['unset in a dumb terminal', undefined, undefined, 0],
  ] as const)('respects colors %s in a fresh process', (_label, forceColor, noColor, level) => {
    const scratch = fs.mkdtempSync(path.join(process.cwd(), '.presenter-color-'));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env, WF_HOME: scratch, TERM: 'dumb', NODE_NO_WARNINGS: '1',
        TS_NODE_PROJECT: path.join(process.cwd(), 'tsconfig.json'), TS_NODE_TRANSPILE_ONLY: '1',
      };
      delete env.FORCE_COLOR;
      delete env.NO_COLOR;
      if (forceColor !== undefined) env.FORCE_COLOR = forceColor;
      if (noColor !== undefined) env.NO_COLOR = noColor;
      const script = [
        `const { CliPresenter } = require(${JSON.stringify(path.join(process.cwd(), 'src/common/presentation/cli-presenter.service'))})`,
        'const presenter = new CliPresenter()',
        "presenter.stageHeader(2, 'Plan')",
        "presenter.progress('Working')",
        "presenter.outcome('success', 'Done')",
      ].join(';');
      const result = spawnSync(process.execPath, ['-r', require.resolve('ts-node/register'), '-e', script], {
        cwd: os.tmpdir(), env, encoding: 'utf8',
      });
      const palette = new chalk.Instance({ level });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toBe([
        palette.bold.yellow('\n🤖 STAGE 2: Plan'), palette.gray('Working'), palette.green('✔ Done'), '',
      ].join('\n'));
      const logDirectory = path.join(scratch, 'logs');
      const [logFile] = fs.readdirSync(logDirectory);
      const lines = fs.readFileSync(path.join(logDirectory, logFile), 'utf8').trimEnd().split('\n');
      expect(lines.map(line => line.slice(line.indexOf('[INFO]')))).toEqual([
        '[INFO] [presenter] ', '[INFO] [presenter] 🤖 STAGE 2: Plan',
        '[INFO] [presenter] Working', '[INFO] [presenter] ✔ Done',
      ]);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});
