import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as runtimeAssets from '../common/utils/runtime-assets';
import { resolveUiProbeRuntime } from './ui-probe-runtime';

jest.mock('os', () => {
  const actualOs = jest.requireActual<typeof import('os')>('os');
  return { ...actualOs, homedir: jest.fn() };
});

const projectRoot = path.join(__dirname, '..', '..');

describe('resolveUiProbeRuntime', () => {
  afterEach(() => jest.restoreAllMocks());

  it('points at the driver script that exists on disk', () => {
    jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(false);
    const runtime = resolveUiProbeRuntime();
    expect(fs.existsSync(runtime.driverPath)).toBe(true);
    expect(path.basename(runtime.driverPath)).toBe('ui-probe-driver.js');
  });

  it('resolves Playwright from the wf project root', () => {
    jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(false);
    expect(fs.existsSync(path.join(resolveUiProbeRuntime().playwrightRoot, 'package.json'))).toBe(true);
    expect(path.resolve(resolveUiProbeRuntime().playwrightRoot)).toBe(path.resolve(projectRoot));
  });

  it('pins Playwright to an exact version', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    expect(manifest.dependencies.playwright).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('extracts the driver and points at ~/.wf/playwright in the single-binary build', () => {
    jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(true);
    jest.mocked(os.homedir).mockReturnValue('/home/tester');
    const mockExtract = jest.spyOn(runtimeAssets, 'extractRuntimeAsset').mockImplementation(({ destPath }) => destPath);

    const runtime = resolveUiProbeRuntime();

    expect(runtime).toEqual({
      driverPath: '/home/tester/.wf/bin/ui-probe/ui-probe-driver.js',
      playwrightRoot: '/home/tester/.wf/playwright',
    });
    expect(mockExtract).toHaveBeenCalledTimes(1);
    expect(mockExtract.mock.calls[0][0]).toEqual({
      assetKey: 'ui-probe-driver.js',
      destPath: '/home/tester/.wf/bin/ui-probe/ui-probe-driver.js',
      mode: 0o644,
    });
  });

  it('uses the asset key that sea-config.json bundles for the driver', () => {
    const seaConfig = JSON.parse(fs.readFileSync(path.join(projectRoot, 'scripts', 'sea', 'sea-config.json'), 'utf8'));
    expect(seaConfig.assets['ui-probe-driver.js']).toBe('src/bootstrap/ui-probe/ui-probe-driver.js');
  });
});
