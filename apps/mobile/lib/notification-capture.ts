const ANDROID_PACKAGE_NAME = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/;

export type NotificationAppChoice = {
  label: string;
  packageName: string;
};

/**
 * Every app is captured unless it was turned off (ADR-0027), so an empty list is valid and means
 * all apps are on. Every entry that is present must still be a valid Android package name.
 */
export function isValidNotificationDisabledPackages(packages: readonly string[]): boolean {
  return packages.every((name) => ANDROID_PACKAGE_NAME.test(name));
}

export function normalizeNotificationAppChoices(
  apps: readonly NotificationAppChoice[],
): NotificationAppChoice[] {
  const byPackage = new Map<string, NotificationAppChoice>();

  for (const app of apps) {
    if (!ANDROID_PACKAGE_NAME.test(app.packageName) || byPackage.has(app.packageName)) continue;
    const label = app.label.trim();
    byPackage.set(app.packageName, {
      label: label.length > 0 ? label : app.packageName,
      packageName: app.packageName,
    });
  }

  return [...byPackage.values()].sort(
    (left, right) =>
      left.label.localeCompare(right.label, undefined, { sensitivity: "base" }) ||
      left.packageName.localeCompare(right.packageName),
  );
}

export function filterNotificationAppChoices(
  apps: readonly NotificationAppChoice[],
  query: string,
): NotificationAppChoice[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (normalizedQuery.length === 0) return [...apps];
  return apps.filter(
    (app) =>
      app.label.toLocaleLowerCase().includes(normalizedQuery) ||
      app.packageName.toLocaleLowerCase().includes(normalizedQuery),
  );
}

export function toggleNotificationAppSelection(
  packages: readonly string[],
  packageName: string,
): string[] {
  return packages.includes(packageName)
    ? packages.filter((selected) => selected !== packageName)
    : [...packages, packageName];
}
