import * as path from 'path';
import { ConfigurationError } from '../common/utils/errors';
import { isSeaRuntime } from '../common/utils/runtime-assets';

export interface UiProbeRuntime {
  driverPath: string;
  playwrightRoot: string;
}

export const resolveUiProbeRuntime = (): UiProbeRuntime => {
  if (isSeaRuntime()) {
    throw new ConfigurationError(
      'UI verification is not available in the single-binary build yet; use the npm install of wf',
    );
  }
  return {
    driverPath: path.join(__dirname, '..', 'bootstrap', 'ui-probe', 'ui-probe-driver.js'),
    playwrightRoot: path.join(__dirname, '..', '..'),
  };
};
