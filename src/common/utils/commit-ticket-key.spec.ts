import { extractTicketKeyFromSourceName } from './commit-ticket-key';

describe('extractTicketKeyFromSourceName', () => {
  it.each([
    ['2026-11-12-proj-4220-checkout-country', 'PROJ-4220'],
    ['PROJ-4220', 'PROJ-4220'],
    ['2026-11-12-cop-12-fix-login', 'COP-12'],
  ])('finds the ticket key in %s', (sourceName, expected) => {
    expect(extractTicketKeyFromSourceName(sourceName)).toBe(expected);
  });

  it.each([
    '2026-12-22-two-call-investigation-2-helpers',
    '2026-11-12-fix-utf-8-handling',
  ])(
    'ignores a word-and-number phrase in the middle of %s',
    sourceName => {
      expect(extractTicketKeyFromSourceName(sourceName)).toBeUndefined();
    }
  );

  it.each(['2026-11-12-checkout-country', 'plan', '2026-11-12'])(
    'returns undefined when %s has no ticket key',
    sourceName => {
      expect(extractTicketKeyFromSourceName(sourceName)).toBeUndefined();
    }
  );
});
