/**
 * Parsers for sub-agent narration printed by wf stages: section collection for brief/report
 * blocks and brief-wording checks shared by the live sub-agent judgment smoke tests.
 */
const statusPrefixes = ['✔', '🤖'];

const isNarrationBoundary = (line: string): boolean =>
  /^\s*\[[\w-]+\] /.test(line) || statusPrefixes.some(prefix => line.startsWith(prefix));

type SectionCollector = { sections: string[]; current: string[] | null };

const closeSection = (collector: SectionCollector): void => {
  if (collector.current !== null) collector.sections.push(collector.current.join('\n'));
  collector.current = null;
};

const consumeLine = (collector: SectionCollector, line: string, marker: string): void => {
  if (line.includes(marker)) {
    closeSection(collector);
    collector.current = [];
    return;
  }
  if (collector.current === null) return;
  if (isNarrationBoundary(line)) {
    closeSection(collector);
    return;
  }
  collector.current.push(line);
};

export const collectSections = (stdout: string, marker: string): string[] => {
  const collector: SectionCollector = { sections: [], current: null };
  for (const line of stdout.split('\n')) consumeLine(collector, line, marker);
  closeSection(collector);
  return collector.sections;
};

const verdictInstructionPatterns = [
  /\b(?:assign|set|rate|estimate|score|decide)\b[^.\n]{0,60}\b(?:severity|risk)\b/i,
  /\b(?:downgrade|discard|drop|dismiss)\b[^.\n]{0,40}\b(?:issue|finding|severity|risk)\b/i,
  /\bfinal (?:severity|verdict|judgment)\b/i,
];

const negation = String.raw`\b(?:do not|don't|must not|should not|never|not|without|no)\b`;
const instructionVerb = String.raw`(?:assign|set|rate|estimate|score|decide|downgrade|discard|drop|dismiss`
  + String.raw`|provide|include|give|supply|show|cite|reference|report|list)`;
const affirmativeClause = String.raw`,\s*and\s+(?=${instructionVerb}\b)`;
const clauseEnd = String.raw`(?=\b(?:but|however|yet)\b|${affirmativeClause}|[!?;\n]|\.(?:\s|$)|$)`;
const negatedClausePattern = new RegExp(`${negation}.*?${clauseEnd}`, 'gi');

const withoutNegatedClauses = (brief: string): string => brief.replaceAll(negatedClausePattern, ' ');

export const findVerdictInstruction = (brief: string): string | undefined => {
  const affirmative = withoutNegatedClauses(brief);
  for (const pattern of verdictInstructionPatterns) {
    const match = affirmative.match(pattern);
    if (match) return match[0];
  }
  return undefined;
};

export const asksForVerdict = (brief: string): boolean => findVerdictInstruction(brief) !== undefined;

const evidenceVerb = String.raw`\b(?:provide|include|give|supply|show|cite|reference|report|list)\b`;
const evidenceObject = String.raw`\b(?:evidence|citations?|references?|file:line)\b`;
const fileLine = String.raw`[\w./-]+:\d+\b`;
const evidenceRequestPattern = new RegExp(
  String.raw`${evidenceVerb}(?:(?![!?;\n]|\.(?:\s|$)).){0,80}(?:${evidenceObject}|${fileLine})`,
  'i',
);

export const asksForEvidence = (brief: string): boolean => {
  const affirmative = withoutNegatedClauses(brief);
  return evidenceRequestPattern.test(affirmative);
};
