import { extractTicketKey } from './extract-ticket-key';

describe('extractTicketKey', () => {
  it.each([
    [['PROJ-123: Fix login', 'other'], 'PROJ-123'],
    [['Fix login', 'PROJ-9__fix-login'], 'PROJ-9'],
    [['AB2-10 and CD-5'], 'AB2-10'],
    [['no key', undefined], undefined],
    [[], undefined],
  ])('reads the first key from %j', (candidates, expected) => {
    expect(extractTicketKey(candidates)).toBe(expected);
  });
});
