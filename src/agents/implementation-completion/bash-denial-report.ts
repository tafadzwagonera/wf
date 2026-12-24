import { appendToLogFile } from '../../common/logger/log-file-writer';
import type { PlanProblem } from '../../common/types/agent.schema';

const denialMarkers = ['denied', 'don\'t ask', 'not permitted'];
const bashMarkers = ['bash', 'verification command'];

const isBashDenialReport = ({ reason }: PlanProblem): boolean => {
  const text = reason.toLowerCase();
  return denialMarkers.some(marker => text.includes(marker)) && bashMarkers.some(marker => text.includes(marker));
};

export const dropBashDenialReports = (planProblems: PlanProblem[]): PlanProblem[] =>
  planProblems.filter(problem => {
    if (!isBashDenialReport(problem)) return true;
    appendToLogFile('INFO', `plan-problem.dropped step=${problem.step} reason=bash-denied`, 'plan-problem');
    return false;
  });
