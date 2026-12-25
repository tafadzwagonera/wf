const TICKET_KEY_PATTERN = /[A-Z][A-Z0-9]+-\d+/;

export const extractTicketKey = (candidates: Array<string | undefined>): string | undefined =>
  candidates.map(candidate => TICKET_KEY_PATTERN.exec(candidate ?? '')?.[0]).find(Boolean);
