import { dropBashDenialReports } from './bash-denial-report';
import * as logFileWriter from '../../common/logger/log-file-writer';
import type { PlanProblem } from '../../common/types/agent.schema';

const createMockProblem = (reason: string, step = 1): PlanProblem => ({ step, reason, instead: 'left unchanged' });

describe('dropBashDenialReports', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    'Bash was denied after the first call, so I could not run the verification commands',
    'Permission to use Bash has been denied because Claude Code is running in don\'t ask mode',
    'the harness denied the verification command: bash -c eslint',
  ])('drops a report about a denied Bash call: %s', reason => {
    jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);

    expect(dropBashDenialReports([createMockProblem(reason)])).toEqual([]);
  });

  it.each([
    'file is protected',
    'git mv is blocked',
    'Edit under .claude/docs was denied by permission',
    'Bash script step is ambiguous',
  ])('keeps a genuine plan problem: %s', reason => {
    const problems = [createMockProblem(reason)];

    expect(dropBashDenialReports(problems)).toEqual(problems);
  });

  it('keeps genuine problems and logs each dropped one', () => {
    const mockAppend = jest.spyOn(logFileWriter, 'appendToLogFile').mockImplementation(() => undefined);
    const genuine = createMockProblem('file is protected', 2);

    const kept = dropBashDenialReports([createMockProblem('Bash was denied', 1), genuine]);

    expect(kept).toEqual([genuine]);
    expect(mockAppend).toHaveBeenCalledTimes(1);
    expect(mockAppend.mock.calls[0]).toEqual(['INFO', 'plan-problem.dropped step=1 reason=bash-denied', 'plan-problem']);
  });
});
