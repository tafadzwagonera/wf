import * as fs from 'node:fs';
import * as path from 'node:path';
import { restoreEnv, withEnv } from '../testing/env';
import { createTempDir } from '../testing/temp-dir';
import { findExecutableOnPath, isExecutableFile } from './find-executable-on-path';

describe('findExecutableOnPath', () => {
  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
  });

  const writeTool = (dir: string, name: string, mode: number): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, '#!/bin/sh\n');
    fs.chmodSync(file, mode);
    return file;
  };

  it('returns the first executable found on PATH', () => {
    const first = createTempDir('find-exec-first');
    const second = createTempDir('find-exec-second');
    const expected = writeTool(first, 'sometool', 0o755);
    writeTool(second, 'sometool', 0o755);
    withEnv({ PATH: [first, second].join(path.delimiter) });

    expect(findExecutableOnPath('sometool')).toBe(expected);
  });

  it('returns undefined when the file is missing', () => {
    withEnv({ PATH: createTempDir('find-exec-empty') });

    expect(findExecutableOnPath('sometool')).toBeUndefined();
  });

  it('returns undefined when the file is not executable', () => {
    const dir = createTempDir('find-exec-plain');
    writeTool(dir, 'sometool', 0o644);
    withEnv({ PATH: dir });

    expect(findExecutableOnPath('sometool')).toBeUndefined();
  });
});

describe('isExecutableFile', () => {
  it('is true for an executable file', () => {
    expect(isExecutableFile(process.execPath)).toBe(true);
  });

  it('is false for a missing path', () => {
    expect(isExecutableFile(path.join(createTempDir('is-exec-missing'), 'nothing'))).toBe(false);
  });

  it('is false for a plain file', () => {
    const file = path.join(createTempDir('is-exec-plain'), 'plain');
    fs.writeFileSync(file, '');
    fs.chmodSync(file, 0o644);

    expect(isExecutableFile(file)).toBe(false);
  });
});
