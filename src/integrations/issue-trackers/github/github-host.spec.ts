import { ConfigurationError } from '../../../common/utils/errors';
import { expandGitHubRepo, isGitHubHost } from './github-host';

describe('isGitHubHost', () => {
  it.each([
    ['https://github.com/o/r/pull/1', undefined, true],
    ['https://gitlab.com/o/r/pull/1', undefined, false],
    ['https://notgithub.com/o/r/pull/1', undefined, false],
    ['https://github.com/o/r/pull/1', 'https://api.github.com', true],
    ['https://ghe.example.com/o/r/pull/1', 'https://ghe.example.com/api/v3', true],
    ['https://github.com/o/r/pull/1', 'https://ghe.example.com/api/v3', false],
    ['not a url', undefined, false],
  ])('returns the host verdict for %s with baseUrl %s', (url, baseUrl, expected) => {
    expect(isGitHubHost(url, baseUrl)).toBe(expected);
  });
});

describe('expandGitHubRepo', () => {
  it.each([
    ['acme/widgets', undefined, 'acme/widgets'],
    ['acme/widgets', 'other/thing', 'acme/widgets'],
    ['widgets', 'acme/thing', 'acme/widgets'],
  ])('expands %s with defaultRepo %s to %s', (repo, defaultRepo, expected) => {
    expect(expandGitHubRepo(repo, defaultRepo)).toBe(expected);
  });

  it('throws a ConfigurationError for a bare repo without defaultRepo', () => {
    expect(() => expandGitHubRepo('widgets')).toThrow(ConfigurationError);
  });
});
