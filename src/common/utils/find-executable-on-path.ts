import * as fs from 'node:fs';
import * as path from 'node:path';

export const isExecutableFile = (candidate: string): boolean => {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
};

export const findExecutableOnPath = (tool: string): string | undefined => {
  const candidates = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, tool));
  return candidates.find(isExecutableFile);
};
