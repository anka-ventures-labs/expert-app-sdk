// Publish in dependency order. The Atum adapter and devkit follow their own
// version line. Deprecated channel packages are tested but never released.
export const releasePackages = [
  "runtime", "commerce", "console", "workflows", "react", "consent", "memory", "atum", "atum-id", "atum-devkit",
];

const atumVersions = { "0.2.0": "0.4.0", "0.3.0": "0.5.0" };

export function releaseVersion(workspace, sdkVersion) {
  if (workspace === "atum" || workspace === "atum-devkit") {
    return atumVersions[sdkVersion] ?? sdkVersion;
  }
  if (workspace === "atum-id") {
    return "0.1.0";
  }
  return sdkVersion;
}
