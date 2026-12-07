import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

interface WarnLogger {
  warn: (message: string) => void;
}

export const createResolutionDiffDir = (): string =>
  fs.mkdtempSync(path.join(os.tmpdir(), 'wf-review-resolution-'));

export const saveResolutionDiff = (
  { dir, round, diff, logger }: { dir: string; round: number; diff: string; logger: WarnLogger }
): string | undefined => {
  const diffPath = path.join(dir, `round-${round}.diff`);
  try {
    fs.writeFileSync(diffPath, diff);
    return diffPath;
  } catch (error) {
    logger.warn(`review.history.diff-save-failed path=${diffPath} error=${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
};
