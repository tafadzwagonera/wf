const TICKET_KEY_PATTERN = /[A-Za-z]+-\d+/;

/**
 * Finds the tracker ticket key embedded in a custom plan or source name such as
 * `2026-11-12-wbp-4220-checkout-country`.
 *
 * @param sourceName - Custom plan or source name
 * @returns The upper-cased ticket key (e.g. `WBP-4220`), or undefined when the name embeds none
 */
export const extractTicketKeyFromSourceName = (sourceName: string): string | undefined =>
  TICKET_KEY_PATTERN.exec(sourceName)?.[0].toUpperCase();
