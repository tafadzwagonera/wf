import * as os from 'os';
import * as path from 'path';
import { extractRuntimeAsset, isSeaRuntime } from '../common/utils/runtime-assets';
import { resolvePlaywrightRoot } from './ui-probe-playwright-install';

export interface UiProbeRuntime {
  driverPath: string;
  playwrightRoot: string;
}

const SEA_DRIVER_ASSET_KEY = 'ui-probe-driver.js';

const extractSeaDriver = (): string =>
  extractRuntimeAsset({
    assetKey: SEA_DRIVER_ASSET_KEY,
    destPath: path.join(os.homedir(), '.wf', 'bin', 'ui-probe', 'ui-probe-driver.js'),
    mode: 0o644,
  });

export const resolveUiProbeRuntime = (): UiProbeRuntime => {
  if (isSeaRuntime()) {
    return { driverPath: extractSeaDriver(), playwrightRoot: resolvePlaywrightRoot() };
  }
  return {
    driverPath: path.join(__dirname, '..', 'bootstrap', 'ui-probe', 'ui-probe-driver.js'),
    playwrightRoot: path.join(__dirname, '..', '..'),
  };
};
