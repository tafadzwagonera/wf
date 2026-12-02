import * as fs from 'fs';
import * as path from 'path';
import { ConfigurationError } from '../common/utils/errors';
import * as runtimeAssets from '../common/utils/runtime-assets';
import { resolveUiProbeRuntime } from './ui-probe-runtime';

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

  it('throws ConfigurationError in the single-binary build', () => {
    jest.spyOn(runtimeAssets, 'isSeaRuntime').mockReturnValue(true);
    expect(() => resolveUiProbeRuntime()).toThrow(ConfigurationError);
    expect(() => resolveUiProbeRuntime()).toThrow('UI verification is not available in the single-binary build yet');
  });
});
