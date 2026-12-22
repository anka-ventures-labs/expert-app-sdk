// Publish in dependency order. The Atum adapter and devkit follow their own
// version line. Deprecated channel packages are tested but never released.
export const releasePackages = [
  "runtime", "commerce", "console", "workflows", "react", "consent", "memory", "atum", "atum-devkit",
];

export function releaseVersion(workspace, sdkVersion) {
  if (sdkVersion === "0.2.0" && (workspace === "atum" || workspace === "atum-devkit")) {
    return "0.4.0";
  }
  return sdkVersion;
}
