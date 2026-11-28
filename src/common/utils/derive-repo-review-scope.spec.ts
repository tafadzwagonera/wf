import { deriveRepoReviewScope } from './derive-repo-review-scope';

describe('naming the repo scope of a multi-repo review artifact', () => {
  afterEach(() => jest.restoreAllMocks());

  it('uses the basename when no sibling shares it', () => {
    expect(deriveRepoReviewScope({ repoDir: '/work/one/app', siblingDirs: ['/work/two/api'] })).toBe('app');
  });

  it('gives same-named repositories distinct scopes', () => {
    const scopeOne = deriveRepoReviewScope({ repoDir: '/work/one/app', siblingDirs: ['/work/two/app'] });
    const scopeTwo = deriveRepoReviewScope({ repoDir: '/work/two/app', siblingDirs: ['/work/one/app'] });

    expect(scopeOne).toMatch(/^app-[0-9a-f]{8}$/);
    expect(scopeTwo).toMatch(/^app-[0-9a-f]{8}$/);
    expect(scopeOne).not.toBe(scopeTwo);
  });
});
