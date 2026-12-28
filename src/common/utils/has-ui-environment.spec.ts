import { hasUiEnvironment } from './has-ui-environment';

describe('hasUiEnvironment', () => {
  it.each([
    ['the root has a UI environment', { designSystem: { hasUiEnvironment: true } }, true],
    [
      'a workspace package has a UI environment',
      { workspacePackages: [{ designSystem: { hasUiEnvironment: true } }] },
      true,
    ],
    [
      'neither root nor packages have one',
      {
        designSystem: { hasUiEnvironment: false },
        workspacePackages: [{ designSystem: { hasUiEnvironment: false } }, {}],
      },
      false,
    ],
    ['nothing is detected', {}, false],
  ])('when %s', (_name, conventions, expected) => {
    expect(hasUiEnvironment(conventions)).toBe(expected);
  });
});
