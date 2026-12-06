describe('main bootstrap', () => {
  const originalArgv = process.argv;

  beforeEach(() => {
    jest.resetModules();
    process.argv = ['node', 'wf', 'issue:review', '--criteria', 'criteria.txt'];
  });

  afterEach(() => {
    process.argv = originalArgv;
    jest.restoreAllMocks();
    jest.resetModules();
  });

  describe('anchor repo from cwd', () => {
    it('rewrites process.argv and resolves config from the anchor argv', async () => {
      process.argv = ['node', 'wf', 'issue:plan', 'ABC-1', '-r', 'other'];
      jest.spyOn(process, 'exit').mockImplementation(((_code?: number) => undefined) as never);
      const anchorArgv = ['issue:plan', 'ABC-1', '-r', '/repos/wf', '-r', 'other'];
      const mockResolveAnchorArgv = jest.fn().mockResolvedValue(anchorArgv);
      const mockResolveConfigCwd = jest.fn().mockReturnValue('/repos/wf');
      const mockInitializeWfConfig = jest.fn().mockResolvedValue(undefined);
      const mockRun = jest.fn().mockResolvedValue(undefined);

      jest.doMock('nest-commander', () => ({ CommandFactory: { run: mockRun } }));
      jest.doMock('./bootstrap/is-help-invocation', () => ({ isHelpInvocation: jest.fn().mockReturnValue(false) }));
      jest.doMock('./bootstrap/anchor-repo', () => ({
        resolveAnchorArgv: mockResolveAnchorArgv,
      }));
      jest.doMock('./bootstrap/confirm-anchor', () => ({ confirmAnchor: jest.fn() }));
      jest.doMock('./bootstrap/resolve-config-cwd', () => ({ resolveConfigCwd: mockResolveConfigCwd }));
      jest.doMock('./config/wf-config-loader', () => ({ initializeWfConfig: mockInitializeWfConfig }));
      jest.doMock('./app.module', () => ({ AppModule: class AppModule {} }));

      await jest.isolateModulesAsync(async () => {
        require('./main');
        await new Promise(resolve => setImmediate(resolve));
      });

      expect(mockResolveAnchorArgv).toHaveBeenCalledTimes(1);
      expect(mockResolveAnchorArgv.mock.calls[0][0].argv).toEqual(['issue:plan', 'ABC-1', '-r', 'other']);
      expect(mockResolveConfigCwd).toHaveBeenCalledWith(anchorArgv);
      expect(mockInitializeWfConfig).toHaveBeenCalledWith('/repos/wf');
      expect(process.argv).toEqual(['node', 'wf', ...anchorArgv]);
    });
  });

  describe('startup-time command failures', () => {
    it('exits with code 1 when bootstrap rejects during command startup', async () => {
      const exitSpy = jest.spyOn(process, 'exit').mockImplementation(((_code?: number) => undefined) as never);
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      jest.doMock('nest-commander', () => ({
        CommandFactory: {
          run: jest.fn().mockRejectedValue(new Error('Criteria file must be a Markdown (.md) file: criteria.txt')),
        },
      }));
      jest.doMock('./bootstrap/is-help-invocation', () => ({
        isHelpInvocation: jest.fn().mockReturnValue(false),
      }));
      jest.doMock('./bootstrap/resolve-config-cwd', () => ({
        resolveConfigCwd: jest.fn().mockReturnValue(process.cwd()),
      }));
      jest.doMock('./config/wf-config-loader', () => ({
        initializeWfConfig: jest.fn().mockResolvedValue(undefined),
      }));
      jest.doMock('./app.module', () => ({
        AppModule: class AppModule {},
      }));

      await jest.isolateModulesAsync(async () => {
        require('./main');
        await new Promise(resolve => setImmediate(resolve));
      });

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Criteria file must be a Markdown (.md) file: criteria.txt')
      );
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });
});
