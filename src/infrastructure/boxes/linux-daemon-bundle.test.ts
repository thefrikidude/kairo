import test from "node:test";
import assert from "node:assert/strict";
import { DAEMON_PROTOCOL_VERSION } from "../../interface/desktop/backend/daemon/protocol.js";
import {
  DAEMON_RUNTIME_PACKAGES,
  LINUX_DAEMON_BUNDLE_FORMAT,
  UnsupportedPlatformError,
  bundleArchiveName,
  daemonBundlePackageJson,
  dockerPlatformForTarget,
  isCompatibleBundleManifest,
  meetsMinNodeVersion,
  parseLinuxDaemonBundleManifest,
  parseNodeSemver,
  renderDaemonLauncherScript,
  resolveLinuxBundleTarget,
} from "./linux-daemon-bundle.js";

test("resolveLinuxBundleTarget normalizes Node and uname arch strings", () => {
  assert.equal(resolveLinuxBundleTarget("linux", "arm64"), "linux-arm64");
  assert.equal(resolveLinuxBundleTarget(" Linux ", " aarch64 "), "linux-arm64");
  assert.equal(resolveLinuxBundleTarget("linux", "x64"), "linux-x64");
  assert.equal(resolveLinuxBundleTarget("linux", "x86_64"), "linux-x64");
  assert.equal(resolveLinuxBundleTarget("linux", "amd64"), "linux-x64");
});

test("resolveLinuxBundleTarget rejects unsupported platforms with a clear error", () => {
  assert.throws(
    () => resolveLinuxBundleTarget("darwin", "arm64"),
    (error: unknown) =>
      error instanceof UnsupportedPlatformError &&
      /Unsupported platform for Kairo's Linux daemon bundle: darwin\/arm64\./.test(error.message),
  );
  assert.throws(
    () => resolveLinuxBundleTarget("linux", "armv7l"),
    (error: unknown) =>
      error instanceof UnsupportedPlatformError &&
      /Supported targets are linux-arm64 and linux-x64\./.test(error.message),
  );
});

test("dockerPlatformForTarget and bundleArchiveName match supported targets", () => {
  assert.equal(dockerPlatformForTarget("linux-arm64"), "linux/arm64");
  assert.equal(dockerPlatformForTarget("linux-x64"), "linux/amd64");
  assert.equal(bundleArchiveName("linux-arm64"), "kairo-daemon-linux-arm64.tar.gz");
  assert.equal(bundleArchiveName("linux-x64"), "kairo-daemon-linux-x64.tar.gz");
});

test("parseNodeSemver and meetsMinNodeVersion handle prereleases and older versions", () => {
  assert.deepEqual(parseNodeSemver("v24.22.3"), [24, 22, 3]);
  assert.deepEqual(parseNodeSemver("24.21.0-rc.1"), [24, 21, 0]);
  assert.equal(parseNodeSemver("not-a-version"), undefined);
  assert.equal(meetsMinNodeVersion("v24.21.0"), true);
  assert.equal(meetsMinNodeVersion("v24.22.3"), true);
  assert.equal(meetsMinNodeVersion("v25.0.0"), true);
  assert.equal(meetsMinNodeVersion("v24.21.1-rc.1"), true);
  assert.equal(meetsMinNodeVersion("v24.20.9"), false);
  assert.equal(meetsMinNodeVersion("v22.14.0"), false);
  assert.equal(meetsMinNodeVersion("bogus"), false);
});

test("daemonBundlePackageJson extracts only pinned runtime packages and rejects ranges or blanks", () => {
  const pkg = daemonBundlePackageJson({
    "better-sqlite3": "12.11.1",
    "node-pty": "1.1.0",
    "@agentclientprotocol/sdk": "2.6.0",
    react: "19.3.0",
  });
  assert.deepEqual(pkg, {
    private: true,
    type: "module",
    dependencies: {
      "better-sqlite3": "12.11.1",
      "node-pty": "1.1.0",
      "@agentclientprotocol/sdk": "2.6.0",
    },
  });
  assert.throws(
    () => daemonBundlePackageJson({ "better-sqlite3": "12.11.1" }),
    /without a version for node-pty/,
  );
  assert.throws(
    () =>
      daemonBundlePackageJson({
        "better-sqlite3": "   ",
        "node-pty": "1.1.0",
        "@agentclientprotocol/sdk": "2.6.0",
      }),
    /without a version for better-sqlite3/,
  );
  assert.throws(
    () =>
      daemonBundlePackageJson({
        "better-sqlite3": "^12.0.0",
        "node-pty": "1.1.0",
        "@agentclientprotocol/sdk": "2.6.0",
      }),
    /must use an exact version/,
  );
});

test("renderDaemonLauncherScript resolves symlinks and uses physical pwd -P", () => {
  const script = renderDaemonLauncherScript();
  assert.match(script, /^#!\/bin\/sh\nset -eu\n/);
  assert.match(script, /readlink "\$TARGET"/);
  assert.match(script, /pwd -P/);
  assert.match(script, /exec "\$ROOT\/bin\/node" "\$ROOT\/app\/daemon\.js" "\$@"/);
});

test("parseLinuxDaemonBundleManifest validates every field and rejects corrupt manifests", () => {
  const valid = {
    format: LINUX_DAEMON_BUNDLE_FORMAT,
    target: "linux-arm64",
    appVersion: "0.1.2",
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    nodeVersion: "v24.22.0",
    builtAt: "2026-11-24T09:00:00.000Z",
    dependencies: Object.fromEntries(DAEMON_RUNTIME_PACKAGES.map((name) => [name, "1.0.0"])),
  };
  const parsed = parseLinuxDaemonBundleManifest(JSON.stringify(valid));
  assert.deepEqual(parsed, valid);
  assert.equal(isCompatibleBundleManifest(parsed, "linux-arm64"), true);
  assert.equal(isCompatibleBundleManifest(parsed, "linux-x64"), false);
  assert.equal(
    isCompatibleBundleManifest(
      { ...parsed, format: LINUX_DAEMON_BUNDLE_FORMAT + 1 },
      "linux-arm64",
    ),
    false,
  );
  assert.equal(
    isCompatibleBundleManifest(
      { ...parsed, protocolVersion: DAEMON_PROTOCOL_VERSION + 1 },
      "linux-arm64",
    ),
    false,
  );
  assert.equal(
    isCompatibleBundleManifest({ ...parsed, nodeVersion: "v22.0.0" }, "linux-arm64"),
    false,
  );

  const invalidCases: [string, RegExp][] = [
    ["{", /not valid JSON/],
    ["null", /JSON object/],
    ["[]", /JSON object/],
    ['"text"', /JSON object/],
    [JSON.stringify({ ...valid, format: 99 }), /Unsupported Linux daemon bundle format/],
    [
      JSON.stringify({ ...valid, target: "darwin-arm64" }),
      /Unsupported Linux daemon bundle target/,
    ],
    [JSON.stringify({ ...valid, appVersion: "" }), /valid appVersion/],
    [JSON.stringify({ ...valid, appVersion: "0.1.2\n" }), /valid appVersion/],
    [JSON.stringify({ ...valid, protocolVersion: 0 }), /invalid protocolVersion/],
    [JSON.stringify({ ...valid, protocolVersion: 1.5 }), /invalid protocolVersion/],
    [JSON.stringify({ ...valid, nodeVersion: "not-semver" }), /valid nodeVersion/],
    [JSON.stringify({ ...valid, nodeVersion: "v24.20.0" }), /older than required/],
    [JSON.stringify({ ...valid, builtAt: "not-a-date" }), /invalid builtAt/],
    [JSON.stringify({ ...valid, dependencies: null }), /missing dependencies/],
    [JSON.stringify({ ...valid, dependencies: [] }), /missing dependencies/],
    [
      JSON.stringify({ ...valid, dependencies: { "better-sqlite3": "1.0.0" } }),
      /missing dependency node-pty/,
    ],
    [
      JSON.stringify({
        ...valid,
        dependencies: { ...valid.dependencies, "node-pty": "  " },
      }),
      /missing dependency node-pty/,
    ],
  ];
  for (const [raw, pattern] of invalidCases) {
    assert.throws(() => parseLinuxDaemonBundleManifest(raw), pattern);
  }
});
