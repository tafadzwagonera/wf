import * as os from 'node:os';
import * as path from 'node:path';
import { codexTempFilePath } from './codex-temp-file-path';

describe('codexTempFilePath', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns path in os.tmpdir() directory', () => {
    const result = codexTempFilePath('wf-codex-schema', 'json');
    expect(path.dirname(result)).toBe(os.tmpdir());
  });

  it('basename matches pattern and contains process.pid', () => {
    const result = codexTempFilePath('wf-codex-schema', 'json');
    const basename = path.basename(result);
    const pidPattern = /^wf-codex-schema-\d+-[0-9a-f-]{36}\.json$/;
    expect(basename).toMatch(pidPattern);
    expect(basename).toContain(String(process.pid));
  });

  it('100 calls return 100 distinct paths', () => {
    const paths = Array.from({ length: 100 }, () => codexTempFilePath('wf-codex-schema', 'json'));
    const uniquePaths = new Set(paths);
    expect(uniquePaths.size).toBe(100);
  });

  it('ends with correct file extension', () => {
    const result = codexTempFilePath('wf-codex-role', 'toml');
    expect(result).toMatch(/\.toml$/);
  });
});
