type UiEnvironmentSource = { designSystem?: { hasUiEnvironment?: boolean } | null };

export const hasUiEnvironment = (
  conventions: UiEnvironmentSource & { workspacePackages?: ReadonlyArray<UiEnvironmentSource> },
): boolean =>
  conventions.designSystem?.hasUiEnvironment === true
  || (conventions.workspacePackages ?? []).some(pkg => pkg.designSystem?.hasUiEnvironment === true);
