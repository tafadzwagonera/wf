import { isStaleResumeError } from './stale-resume-error';

describe('isStaleResumeError', () => {
  it.each([
    'No conversation found with session ID: abc',
    'session_id not found',
    'Previous response with id \'resp_1\' not found.',
    'invalid thread',
  ])('treats "%s" as a stale resume error', message => {
    expect(isStaleResumeError(new Error(message))).toBe(true);
  });

  it.each([
    'network down',
    'rate limited',
    'response was truncated',
  ])('does not treat "%s" as a stale resume error', message => {
    expect(isStaleResumeError(new Error(message))).toBe(false);
  });
});
