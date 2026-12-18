import * as fs from 'node:fs';
import globalSetup from '../../../test/setup/global-setup';
import { restoreEnv, withEnv } from './env';

describe('jest global setup', () => {
  afterEach(() => {
    fs.rmSync(process.env['WF_TEST_RUN_DIR'] ?? '', { recursive: true, force: true });
    restoreEnv();
  });

  it.each(['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_TEST_DISALLOW_ABBREVIATED_OPTIONS'])(
    'removes %s inherited from a git hook or git library so spec repos behave like a plain checkout',
    name => {
      withEnv({ [name]: 'inherited' });

      globalSetup();

      expect(process.env[name]).toBeUndefined();
    },
  );
});
