import { DAEMON_PROTOCOL_VERSION } from "../../interface/desktop/backend/daemon/protocol.js";

/** Supported prebuilt Linux daemon targets (see docs/internals/remote-boxes.md). */
export const SUPPORTED_LINUX_BUNDLE_TARGETS = ["linux-arm64", "linux-x64"] as const;
export type LinuxBundleTarget = (typeof SUPPORTED_LINUX_BUNDLE_TARGETS)[number];

/** Current layout version for prebuilt Linux daemon archives. */
export const LINUX_DAEMON_BUNDLE_FORMAT = 1;

/** Minimum Node.js version required by the Kairo daemon (matches package.json engines). */
export const MIN_DAEMON_NODE_VERSION = "24.21.0";

/** External runtime npm packages required by the bundled Kairo daemon. */
export const DAEMON_RUNTIME_PACKAGES = [
  "better-sqlite3",
  "node-pty",
  "@agentclientprotocol/sdk",
] as const;

export type LinuxDaemonBundleManifest = {
  format: number;
  target: LinuxBundleTarget;
  appVersion: string;
  protocolVersion: number;
  nodeVersion: string;
  builtAt: string;
  dependencies: Record<string, string>;
};

const EXACT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const NODE_SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

function isCleanSingleLineString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    !CONTROL_CHARS.test(value)
  );
}

/** Parses major.minor.patch from a Node version string (with optional leading v and suffix). */
export function parseNodeSemver(version: string): [number, number, number] | undefined {
  const match = NODE_SEMVER.exec(version);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** True when `version` is a valid semver string at or above `minimum`. */
export function meetsMinNodeVersion(
  version: string,
  minimum: string = MIN_DAEMON_NODE_VERSION,
): boolean {
  const actual = parseNodeSemver(version);
  const required = parseNodeSemver(minimum);
  if (!actual || !required) return false;
  if (actual[0] !== required[0]) return actual[0] > required[0];
  if (actual[1] !== required[1]) return actual[1] > required[1];
  return actual[2] >= required[2];
}

export class UnsupportedPlatformError extends Error {
  constructor(
    readonly platform: string,
    readonly arch: string,
  ) {
    super(
      `Unsupported platform for Kairo's Linux daemon bundle: ${platform}/${arch}. Supported targets are ${SUPPORTED_LINUX_BUNDLE_TARGETS.join(" and ")}.`,
    );
  }
}

/** Normalizes OS and CPU identifiers (Node or uname) into a supported Linux bundle target. */
export function resolveLinuxBundleTarget(platform: string, arch: string): LinuxBundleTarget {
  const normalizedPlatform = platform.trim().toLowerCase();
  const normalizedArch = arch.trim().toLowerCase();
  if (normalizedPlatform === "linux") {
    if (normalizedArch === "arm64" || normalizedArch === "aarch64") return "linux-arm64";
    if (normalizedArch === "x64" || normalizedArch === "x86_64" || normalizedArch === "amd64")
      return "linux-x64";
  }
  throw new UnsupportedPlatformError(platform, arch);
}

/** Maps a Linux bundle target to Docker's `--platform` string. */
export function dockerPlatformForTarget(target: LinuxBundleTarget): "linux/arm64" | "linux/amd64" {
  return target === "linux-arm64" ? "linux/arm64" : "linux/amd64";
}

/** Canonical archive filename for a target bundle. */
export function bundleArchiveName(target: LinuxBundleTarget): string {
  return `kairo-daemon-${target}.tar.gz`;
}

/**
 * Builds the minimal runtime package.json installed inside the Linux builder container.
 * Requires exact pinned semver strings so bundle installs do not drift with floating ranges.
 */
export function daemonBundlePackageJson(versions: Record<string, string | undefined>): {
  private: true;
  type: "module";
  dependencies: Record<string, string>;
} {
  const dependencies: Record<string, string> = {};
  for (const pkg of DAEMON_RUNTIME_PACKAGES) {
    const version = versions[pkg]?.trim();
    if (!version)
      throw new Error(`Cannot build the Linux daemon bundle without a version for ${pkg}.`);
    if (!EXACT_SEMVER.test(version))
      throw new Error(
        `Linux daemon bundle dependency ${pkg} must use an exact version, not "${version}".`,
      );
    dependencies[pkg] = version;
  }
  return { private: true, type: "module", dependencies };
}

/**
 * Generates the POSIX entrypoint script placed at `bin/kairo-daemon` inside the bundle.
 * Resolves symlinks on `$0` and uses `pwd -P` so `process.argv[1]` matches Node ESM's physical
 * `import.meta.url` even when the bundle directory or binary is invoked through a symlink.
 */
export function renderDaemonLauncherScript(): string {
  return [
    "#!/bin/sh",
    "set -eu",
    'TARGET="$0"',
    'while [ -L "$TARGET" ]; do',
    '  LINK="$(readlink "$TARGET")"',
    '  case "$LINK" in',
    '    /*) TARGET="$LINK" ;;',
    '    *) TARGET="$(dirname -- "$TARGET")/$LINK" ;;',
    "  esac",
    "done",
    'ROOT="$(CDPATH= cd -- "$(dirname -- "$TARGET")/.." && pwd -P)"',
    'exec "$ROOT/bin/node" "$ROOT/app/daemon.js" "$@"',
    "",
  ].join("\n");
}

/** Validates a bundle's manifest.json before trusting or launching it. */
export function parseLinuxDaemonBundleManifest(raw: string): LinuxDaemonBundleManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("The Linux daemon bundle manifest is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("The Linux daemon bundle manifest must be a JSON object.");
  const value = parsed as Record<string, unknown>;
  if (value.format !== LINUX_DAEMON_BUNDLE_FORMAT)
    throw new Error(
      `Unsupported Linux daemon bundle format: ${String(value.format)} (expected ${LINUX_DAEMON_BUNDLE_FORMAT}).`,
    );
  if (
    typeof value.target !== "string" ||
    !(SUPPORTED_LINUX_BUNDLE_TARGETS as readonly string[]).includes(value.target)
  )
    throw new Error(`Unsupported Linux daemon bundle target: ${String(value.target)}.`);
  if (!isCleanSingleLineString(value.appVersion))
    throw new Error("The Linux daemon bundle manifest is missing a valid appVersion.");
  if (!Number.isSafeInteger(value.protocolVersion) || (value.protocolVersion as number) < 1)
    throw new Error("The Linux daemon bundle manifest has an invalid protocolVersion.");
  if (!isCleanSingleLineString(value.nodeVersion) || !parseNodeSemver(value.nodeVersion))
    throw new Error("The Linux daemon bundle manifest is missing a valid nodeVersion.");
  if (!meetsMinNodeVersion(value.nodeVersion, MIN_DAEMON_NODE_VERSION))
    throw new Error(
      `The Linux daemon bundle Node version ${value.nodeVersion} is older than required ${MIN_DAEMON_NODE_VERSION}.`,
    );
  if (!isCleanSingleLineString(value.builtAt) || Number.isNaN(Date.parse(value.builtAt)))
    throw new Error("The Linux daemon bundle manifest has an invalid builtAt timestamp.");
  if (
    !value.dependencies ||
    typeof value.dependencies !== "object" ||
    Array.isArray(value.dependencies)
  )
    throw new Error("The Linux daemon bundle manifest is missing dependencies.");
  const dependencies: Record<string, string> = {};
  for (const pkg of DAEMON_RUNTIME_PACKAGES) {
    const version = (value.dependencies as Record<string, unknown>)[pkg];
    if (!isCleanSingleLineString(version))
      throw new Error(`The Linux daemon bundle manifest is missing dependency ${pkg}.`);
    dependencies[pkg] = version;
  }
  return {
    format: value.format,
    target: value.target as LinuxBundleTarget,
    appVersion: value.appVersion,
    protocolVersion: value.protocolVersion as number,
    nodeVersion: value.nodeVersion,
    builtAt: value.builtAt,
    dependencies,
  };
}

/** Returns true when a manifest matches the expected format, target, protocol, and Node floor. */
export function isCompatibleBundleManifest(
  manifest: LinuxDaemonBundleManifest,
  target: LinuxBundleTarget,
): boolean {
  return (
    manifest.format === LINUX_DAEMON_BUNDLE_FORMAT &&
    manifest.target === target &&
    manifest.protocolVersion === DAEMON_PROTOCOL_VERSION &&
    meetsMinNodeVersion(manifest.nodeVersion, MIN_DAEMON_NODE_VERSION)
  );
}
