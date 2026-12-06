import { stripVTControlCharacters } from 'node:util';
import { runPostPullDependencyInstall } from './post-pull-install';
import { CliPresenter } from '../presentation/cli-presenter.service';
import type { ConsolaService } from '../presentation/consola.service';
import { installDependencies } from './install-dependencies';

jest.mock('./install-dependencies');

const mockInstallDependencies = jest.mocked(installDependencies);

describe('runPostPullDependencyInstall', () => {
  let consoleSpy: jest.SpiedFunction<typeof console.log>;

  beforeEach(() => {
    consoleSpy = jest.spyOn(console, 'log').mockImplementation();
    mockInstallDependencies.mockResolvedValue({ packageManager: 'npm', success: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('does not call installDependencies when skip is true', async () => {
    await runPostPullDependencyInstall('/repo', true);
    expect(mockInstallDependencies).not.toHaveBeenCalled();
  });

  it('calls installDependencies when skip is false', async () => {
    await runPostPullDependencyInstall('/repo', false);
    expect(mockInstallDependencies).toHaveBeenCalledWith('/repo');
  });

  it('calls installDependencies when skip is omitted', async () => {
    await runPostPullDependencyInstall('/repo');
    expect(mockInstallDependencies).toHaveBeenCalledWith('/repo');
  });

  it('logs success when installDependencies succeeds', async () => {
    mockInstallDependencies.mockResolvedValue({ packageManager: 'yarn', success: true });
    await runPostPullDependencyInstall('/repo');
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Dependencies updated via yarn'));
  });

  it('suppresses the success message when silent', async () => {
    mockInstallDependencies.mockResolvedValue({ packageManager: 'yarn', success: true });
    await runPostPullDependencyInstall('/repo', false, true);
    expect(consoleSpy).not.toHaveBeenCalled();
  });

  it('still logs a warning when silent', async () => {
    mockInstallDependencies.mockResolvedValue({ packageManager: 'npm', success: false, warning: 'npm not found' });
    await runPostPullDependencyInstall('/repo', false, true);
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('npm not found'));
  });

  it('logs a warning and resolves when installDependencies fails', async () => {
    mockInstallDependencies.mockResolvedValue({ packageManager: 'npm', success: false, warning: 'npm not found' });
    await expect(runPostPullDependencyInstall('/repo')).resolves.toBeUndefined();
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('npm not found'));
  });

  it('logs nothing when installDependencies is skipped', async () => {
    mockInstallDependencies.mockResolvedValue({ packageManager: 'npm', success: true, skipped: true });
    await runPostPullDependencyInstall('/repo');
    expect(consoleSpy).not.toHaveBeenCalled();
  });

  describe('presenter output', () => {
    const createMockPresenter = () => ({ note: jest.fn(), progress: jest.fn() });

    it('reports an install failure as exactly one warning note', async () => {
      mockInstallDependencies.mockResolvedValue({ packageManager: 'npm', success: false, warning: 'npm not found' });
      const mockPresenter = createMockPresenter();

      await runPostPullDependencyInstall('/repo', false, false, mockPresenter as unknown as CliPresenter);

      expect(mockPresenter.note.mock.calls).toEqual([['warning', '⚠ npm not found']]);
      expect(mockPresenter.progress).not.toHaveBeenCalled();
    });

    it('reports a successful install as exactly one progress line', async () => {
      mockInstallDependencies.mockResolvedValue({ packageManager: 'yarn', success: true });
      const mockPresenter = createMockPresenter();

      await runPostPullDependencyInstall('/repo', false, false, mockPresenter as unknown as CliPresenter);

      expect(mockPresenter.progress.mock.calls).toEqual([['  ✔ Dependencies updated via yarn']]);
      expect(mockPresenter.note).not.toHaveBeenCalled();
    });

    it('renders the warning with the same two-space indent and icon as the old console line', () => {
      const mockConsola = { print: jest.fn() };
      const presenter = new CliPresenter(mockConsola as unknown as ConsolaService);

      presenter.note('warning', '⚠ x');

      expect(stripVTControlCharacters(String(mockConsola.print.mock.calls[0][0]))).toBe('  ⚠ x');
    });
  });
});
