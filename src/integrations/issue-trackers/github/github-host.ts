import { ConfigurationError } from '../../../common/utils/errors';

const DEFAULT_GITHUB_HOST = 'github.com';
const DEFAULT_GITHUB_API_HOST = 'api.github.com';

export const resolveGitHubWebHost = (baseUrl?: string): string => {
  if (!baseUrl) return DEFAULT_GITHUB_HOST;
  const { hostname } = new URL(baseUrl);
  return hostname === DEFAULT_GITHUB_API_HOST ? DEFAULT_GITHUB_HOST : hostname;
};

export const isGitHubHost = (url: string, baseUrl?: string): boolean => {
  try {
    return new URL(url).hostname === resolveGitHubWebHost(baseUrl);
  } catch {
    return false;
  }
};

export const expandGitHubRepo = (repo: string, defaultRepo?: string): string => {
  if (repo.includes('/')) return repo;
  if (!defaultRepo) {
    throw new ConfigurationError('Owner required. Provide as owner/repo or set github.defaultRepo in wf.config.*');
  }
  return `${defaultRepo.split('/')[0]}/${repo}`;
};
