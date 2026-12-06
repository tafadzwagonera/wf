import { DryRunPresenter } from './dry-run-presenter.service';
import { ConsolaService } from './consola.service';

const createMockConsola = () => ({ print: jest.fn() });

const createPresenter = () => {
  const mockConsola = createMockConsola();
  const presenter = new DryRunPresenter(mockConsola as unknown as ConsolaService);
  const printed = (): string[] => mockConsola.print.mock.calls.map(call => call[0] as string);
  return { presenter, mockConsola, printed };
};

describe('DryRunPresenter', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('prints the dry-run header with the label and the no-changes notice', () => {
    const { presenter, mockConsola, printed } = createPresenter();

    presenter.header('issue:fetch', 'PROJ-1');

    expect(mockConsola.print).toHaveBeenCalledTimes(2);
    expect(printed()[0]).toContain('🔍 Dry Run  issue:fetch PROJ-1');
    expect(printed()[1]).toContain('no changes will be made');
  });

  it('prints an API call with method, endpoint, platform, description and payload', () => {
    const { presenter, printed } = createPresenter();

    presenter.apiCall({
      method: 'POST',
      endpoint: '/rest/api',
      platform: 'jira',
      description: 'Create issue',
      payloadPreviewLines: ['{"a":1}'],
    } as never);

    const lines = printed();
    expect(lines[0]).toContain('📡');
    expect(lines[0]).toContain('POST');
    expect(lines[0]).toContain('/rest/api');
    expect(lines[0]).toContain('[jira]');
    expect(lines[1]).toContain('↳ Create issue');
    expect(lines[2]).toContain('↳ Payload:');
    expect(lines[3]).toContain('{"a":1}');
  });

  it('truncates file content previews to ten lines and adds an ellipsis', () => {
    const { presenter, printed } = createPresenter();
    const contentPreview = Array.from({ length: 12 }, (_, i) => `line${i}`).join('\n');

    presenter.fileWrite({ operation: 'create', filePath: 'a.md', contentPreview } as never);

    const lines = printed();
    expect(lines).toHaveLength(12);
    expect(lines[0]).toContain('create');
    expect(lines[10]).toContain('line9');
    expect(lines[11]).toContain('...');
  });

  it('prints the summary counts with plurals and skips an empty summary', () => {
    const { presenter, mockConsola, printed } = createPresenter();

    presenter.summary({
      apiCallCount: 2,
      fileCreatedCount: 1,
      fileModifiedCount: 0,
      gitOperationCount: 1,
    } as never);

    expect(printed()[0]).toContain('2 API calls · 1 file created · 1 git op');

    mockConsola.print.mockClear();
    presenter.summary({ apiCallCount: 0, fileCreatedCount: 0, fileModifiedCount: 0, gitOperationCount: 0 } as never);
    expect(mockConsola.print).not.toHaveBeenCalled();
  });

  it('prints skipped and validation lines', () => {
    const { presenter, printed } = createPresenter();

    presenter.skipped('no token');
    presenter.validationResult('Remove --dry-run to execute');

    expect(printed()[0]).toContain('↷ Skipped — no token');
    expect(printed()[1]).toContain('✔ Remove --dry-run to execute');
  });

  it.each([
    ['header', (p: DryRunPresenter) => p.header('issue:fetch', 'PROJ-1')],
    ['apiCall', (p: DryRunPresenter) => p.apiCall({
      method: 'POST', endpoint: '/x', platform: 'jira', description: 'd',
      estimatedResponse: 'ok', payloadPreviewLines: ['{}'],
    } as never)],
    ['fileWrite', (p: DryRunPresenter) => p.fileWrite({ operation: 'create', filePath: 'a', contentPreview: 'x' } as never)],
    ['fileRead', (p: DryRunPresenter) => p.fileRead({ filePath: 'a', exists: true } as never)],
    ['gitOperation', (p: DryRunPresenter) => p.gitOperation({ operation: 'commit', description: 'd' } as never)],
    ['summary', (p: DryRunPresenter) => p.summary({
      apiCallCount: 1, fileCreatedCount: 0, fileModifiedCount: 0, gitOperationCount: 0, terminalOutputLines: ['t'],
    } as never)],
    ['validationResult', (p: DryRunPresenter) => p.validationResult('hint')],
    ['stageHeader', (p: DryRunPresenter) => p.stageHeader('plan')],
    ['skipped', (p: DryRunPresenter) => p.skipped('why')],
    ['noSideEffects', (p: DryRunPresenter) => p.noSideEffects()],
    ['terminalOutput', (p: DryRunPresenter) => p.terminalOutput(['line'])],
  ])('keeps %s output out of the agent log', (_name, act) => {
    const { presenter, mockConsola } = createPresenter();

    act(presenter);

    expect(mockConsola.print.mock.calls.length).toBeGreaterThan(0);
    for (const call of mockConsola.print.mock.calls) expect(call[1]).toEqual({ logToFile: false });
  });
});
