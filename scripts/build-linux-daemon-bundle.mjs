import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function loadBundleHelpers() {
  try {
    const [bundleMod, protoMod] = await Promise.all([
      import(new URL("../dist/infrastructure/boxes/linux-daemon-bundle.js", import.meta.url)),
      import(new URL("../dist/interface/desktop/backend/daemon/protocol.js", import.meta.url)),
    ]);
    return { ...bundleMod, ...protoMod };
  } catch {
    throw new Error(
      "Compiled dist/ modules are missing. Run `pnpm build && pnpm desktop:build` first.",
    );
  }
}

function readFlagValue(argv, index, flag) {
  const value = argv[index + 1];
  if (!value || value.startsWith("-")) {
    throw new Error(`Missing value for ${flag}.`);
  }
  return value;
}

function parseArgs(argv) {
  const result = {
    arch: process.arch === "arm64" ? "arm64" : "x64",
    outDir: resolve(repoRoot, "out/daemon-bundles"),
    nodeImage: process.env.KAIRO_LINUX_NODE_IMAGE || "node:24-bookworm-slim",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--arch") {
      result.arch = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === "--out") {
      result.outDir = resolve(readFlagValue(argv, i, arg));
      i += 1;
    } else if (arg === "--node-image") {
      result.nodeImage = readFlagValue(argv, i, arg);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}.`);
    }
  }
  return result;
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

const {
  DAEMON_PROTOCOL_VERSION,
  DAEMON_RUNTIME_PACKAGES,
  LINUX_DAEMON_BUNDLE_FORMAT,
  MIN_DAEMON_NODE_VERSION,
  bundleArchiveName,
  daemonBundlePackageJson,
  dockerPlatformForTarget,
  isCompatibleBundleManifest,
  parseLinuxDaemonBundleManifest,
  renderDaemonLauncherScript,
  resolveLinuxBundleTarget,
} = await loadBundleHelpers();

const args = parseArgs(process.argv.slice(2));
const target = resolveLinuxBundleTarget("linux", args.arch);
const dockerPlatform = dockerPlatformForTarget(target);
const archiveName = bundleArchiveName(target);
const manifestName = `kairo-daemon-${target}.manifest.json`;

const daemonEntry = resolve(repoRoot, "out/main/daemon.js");
const chunksDir = resolve(repoRoot, "out/main/chunks");
try {
  await stat(daemonEntry);
  await stat(chunksDir);
} catch {
  throw new Error(
    "Missing out/main/daemon.js or out/main/chunks. Run `pnpm build && pnpm desktop:build` first.",
  );
}

const rootPkg = await readJson(resolve(repoRoot, "package.json"));
const installedVersions = {};
for (const pkg of DAEMON_RUNTIME_PACKAGES) {
  const pkgJson = await readJson(resolve(repoRoot, "node_modules", pkg, "package.json"));
  installedVersions[pkg] = pkgJson.version;
}
const runtimePkg = daemonBundlePackageJson(installedVersions);

const workDir = await mkdtemp(join(tmpdir(), "kairo-linux-daemon-build-"));
const contextDir = join(workDir, "ctx");
const exportDir = join(workDir, "out");
try {
  await mkdir(join(contextDir, "bin"), { recursive: true });
  await mkdir(join(contextDir, "app"), { recursive: true });
  await mkdir(exportDir, { recursive: true });
  await writeFile(join(contextDir, "package.json"), `${JSON.stringify(runtimePkg, null, 2)}\n`);
  await writeFile(join(contextDir, "bin", "kairo-daemon"), renderDaemonLauncherScript(), {
    mode: 0o755,
  });
  await writeFile(
    join(contextDir, "app", "package.json"),
    `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`,
  );
  await cp(daemonEntry, join(contextDir, "app", "daemon.js"));
  await cp(chunksDir, join(contextDir, "app", "chunks"), { recursive: true });
  await writeFile(
    join(contextDir, "manifest-input.json"),
    `${JSON.stringify(
      {
        format: LINUX_DAEMON_BUNDLE_FORMAT,
        target,
        appVersion: rootPkg.version,
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        minNodeVersion: MIN_DAEMON_NODE_VERSION,
        dependencies: runtimePkg.dependencies,
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    join(contextDir, "finalize-manifest.cjs"),
    [
      'const fs = require("node:fs");',
      'const input = JSON.parse(fs.readFileSync("/build/manifest-input.json", "utf8"));',
      "const actualTarget = `${process.platform}-${process.arch}`;",
      "if (actualTarget !== input.target) {",
      "  throw new Error(`Built on ${actualTarget}, expected ${input.target}.`);",
      "}",
      "const semver = /^v?(\\d+)\\.(\\d+)\\.(\\d+)(?:[-+].*)?$/;",
      "const parse = (v) => { const m = semver.exec(v); if (!m) throw new Error(`Invalid version: ${v}`); return [Number(m[1]), Number(m[2]), Number(m[3])]; };",
      "const [maj, min, pat] = parse(process.version);",
      "const [reqMaj, reqMin, reqPat] = parse(input.minNodeVersion);",
      "const ok =",
      "  maj > reqMaj ||",
      "  (maj === reqMaj && min > reqMin) ||",
      "  (maj === reqMaj && min === reqMin && pat >= reqPat);",
      "if (!ok) {",
      "  throw new Error(`Bundled Node ${process.version} is older than required ${input.minNodeVersion}.`);",
      "}",
      "const manifest = {",
      "  format: input.format,",
      "  target: input.target,",
      "  appVersion: input.appVersion,",
      "  protocolVersion: input.protocolVersion,",
      "  nodeVersion: process.version,",
      "  builtAt: new Date().toISOString(),",
      "  dependencies: input.dependencies,",
      "};",
      "const serialized = `${JSON.stringify(manifest, null, 2)}\\n`;",
      'fs.writeFileSync("/stage/kairo-daemon/manifest.json", serialized);',
      "fs.writeFileSync(`/out/kairo-daemon-${input.target}.manifest.json`, serialized);",
      "",
    ].join("\n"),
  );

  execFileSync(
    "docker",
    [
      "build",
      "--platform",
      dockerPlatform,
      "--target",
      "artifact",
      "--build-arg",
      `NODE_IMAGE=${args.nodeImage}`,
      "--build-arg",
      `BUNDLE_TARGET=${target}`,
      "--output",
      `type=local,dest=${exportDir}`,
      "-f",
      resolve(repoRoot, "scripts/linux-daemon-bundle.Dockerfile"),
      contextDir,
    ],
    { stdio: "inherit", env: { ...process.env, DOCKER_BUILDKIT: "1" } },
  );

  const manifest = parseLinuxDaemonBundleManifest(
    await readFile(join(exportDir, manifestName), "utf8"),
  );
  if (!isCompatibleBundleManifest(manifest, target)) {
    throw new Error(
      `Built manifest (${manifest.target}, protocol ${manifest.protocolVersion}) does not match expected target ${target}.`,
    );
  }

  await mkdir(args.outDir, { recursive: true });
  const archivePath = join(args.outDir, archiveName);
  const manifestPath = join(args.outDir, manifestName);
  await cp(join(exportDir, archiveName), archivePath);
  await cp(join(exportDir, manifestName), manifestPath);

  const archiveInfo = await stat(archivePath);
  const sizeMb = (archiveInfo.size / (1024 * 1024)).toFixed(1);
  console.log(
    `Built ${archiveName} (${sizeMb} MiB, Node ${manifest.nodeVersion}, protocol ${manifest.protocolVersion}) -> ${archivePath}`,
  );
} finally {
  await rm(workDir, { recursive: true, force: true });
}
