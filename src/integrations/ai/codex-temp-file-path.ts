import { randomUUID } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';

export const codexTempFilePath = (prefix: string, extension: string): string => {
  return path.join(os.tmpdir(), `${prefix}-${process.pid}-${randomUUID()}.${extension}`);
};
