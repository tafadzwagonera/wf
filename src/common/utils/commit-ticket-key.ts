const DATE_PREFIX = String.raw`(?:\d{4}-\d{2}-\d{2}-)?`;
const TICKET_KEY = String.raw`([A-Za-z]+-\d+)`;
const KEY_BOUNDARY = String.raw`(?:-|$)`;
const TICKET_KEY_PATTERN = new RegExp(`^${DATE_PREFIX}${TICKET_KEY}${KEY_BOUNDARY}`);

/**
 * Finds the tracker ticket key leading a custom plan or source name, after an optional date prefix, such as
 * `2026-11-12-proj-4220-checkout-country`. A word-and-number phrase later in the name is not a key.
 *
 * @param sourceName - Custom plan or source name
 * @returns The upper-cased ticket key (e.g. `PROJ-4220`), or undefined when the name embeds none
 */
export const extractTicketKeyFromSourceName = (sourceName: string): string | undefined =>
  TICKET_KEY_PATTERN.exec(sourceName)?.[1].toUpperCase();
