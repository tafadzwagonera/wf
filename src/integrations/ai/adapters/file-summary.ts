import { CliPresenter } from '../../../common/presentation/cli-presenter.service';

/**
 * Prints the end-of-run file summary shared by the CLI and SDK adapters: a sorted list of
 * updated files, agent-declared no-change files, or a note that the run made no file changes.
 */
export const logFileSummary = (
  touchedFiles: Set<string>, notApplicableFiles: Set<string> = new Set(), presenter: CliPresenter = new CliPresenter(),
): void => {
  const declaredOnly = [...notApplicableFiles].filter(f => !touchedFiles.has(f));
  if (touchedFiles.size === 0 && declaredOnly.length === 0) {
    presenter.progress('\n  File summary: no file changes were made.');
    return;
  }
  presenter.section('\n  File summary:');
  for (const f of [...touchedFiles].sort((a, b) => a.localeCompare(b))) presenter.accent(`    - updated: ${f}`);
  for (const f of declaredOnly.sort((a, b) => a.localeCompare(b))) {
    presenter.accent(`    - no change required (agent-declared): ${f}`);
  }
};
