const UI_PATH_PATTERN = /\.(vue|tsx|jsx)\b|\/(?:components|pages|layouts)\//;
const UI_WORD_PATTERN
  = /\b(?:component|page|style|css|classes?|layout|responsive|spacing|padding|margin|typography|colou?r|button|header|footer|hero|card|modal|icon|accessib\w*|aria|design|visual|breakpoint|viewport)\b/i;

/**
 * Returns true when ticket text references frontend file paths, extensions, or
 * UI-vocabulary keywords — used to gate design-system prompt sections.
 */
export const isUiRelevantTicket = (content: string): boolean =>
  UI_PATH_PATTERN.test(content) || UI_WORD_PATTERN.test(content);

/**
 * Lists the file-path and UI-vocabulary terms that make a ticket look UI-relevant.
 *
 * @param content - Ticket text
 * @returns The distinct matched path terms followed by vocabulary terms; empty when none match
 */
export const matchUiRelevantTerms = (content: string): string[] => {
  const pathTerms = [...content.matchAll(new RegExp(UI_PATH_PATTERN.source, 'g'))].map(m => m[0]);
  const wordTerms = [...content.matchAll(new RegExp(UI_WORD_PATTERN.source, 'gi'))].map(m => m[0].toLowerCase());
  return [...new Set([...pathTerms, ...wordTerms])];
};
