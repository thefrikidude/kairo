import { randomBytes } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ensureStateDir } from "../../../../infrastructure/filesystem/platform-paths.js";
import { createDesktopRuntime } from "../index.js";
import { acquireOwnership, AlreadyRunningError } from "./ownership.js";
import { DAEMON_PROTOCOL_VERSION, EXIT_ALREADY_RUNNING, type DaemonIdentity } from "./protocol.js";
import { startDaemonServer } from "./server.js";

/** Where a client finds the daemon: a socket and the token that opens it. */
export const daemonPaths = (directory: string) => ({
  socket: join(directory, "daemon.sock"),
  token: join(directory, "daemon.token"),
});

/** Runs the backend on its own, for any number of clients, until it is asked to stop. */
export async function runDaemon(directory: string, appVersion: string): Promise<void> {
  const paths = daemonPaths(directory);
  const ownership = await acquireOwnership(directory, paths.socket);
  const token = randomBytes(24).toString("hex");
  const identity: DaemonIdentity = {
    pid: process.pid,
    startedAt: ownership.owner.startedAt,
    nonce: ownership.owner.nonce,
    protocol: DAEMON_PROTOCOL_VERSION,
    appVersion,
  };
  // Written by rename, so a client never reads half a token.
  const scratch = `${paths.token}.${process.pid}`;
  await writeFile(scratch, token, { mode: 0o600 });
  await rename(scratch, paths.token);

  let runtime: Awaited<ReturnType<typeof createDesktopRuntime>> | undefined;
  let stopping = false;
  let server: Awaited<ReturnType<typeof startDaemonServer>> | undefined;
  const runtimeReady = (async () => {
    runtime = await createDesktopRuntime((event, payload) => server?.broadcast(event, payload), {
      probe: true,
    });
    await runtime.ready;
    return runtime;
  })();
  runtimeReady.catch(() => {});

  const stop = async (code: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    try {
      await runtime?.close();
      await server?.close();
      await unlink(paths.socket).catch(() => {});
      await unlink(paths.token).catch(() => {});
    } finally {
      await ownership.release();
      process.exit(code);
    }
  };

  server = await startDaemonServer({
    socketPath: paths.socket,
    token,
    identity,
    dispatch: async (request) => {
      const ready = await runtimeReady;
      // The runtime's own shutdown closes it; the daemon then exits.
      if (request.method === "shutdown") return undefined;
      return ready.dispatch(request);
    },
    onShutdown: () => void stop(0),
  });
  process.once("SIGTERM", () => void stop(0));
  process.once("SIGINT", () => void stop(0));
  // The daemon is only usable once the runtime is; a runtime that cannot start ends it.
  await runtimeReady.catch(async (error: unknown) => {
    console.error(
      `Kairo backend could not start: ${error instanceof Error ? error.message : error}`,
    );
    await stop(1);
  });
  console.error(`Kairo backend ready (process ${process.pid}).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const directory = await ensureStateDir();
  runDaemon(directory, process.env.KAIRO_APP_VERSION ?? "dev").catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(error instanceof AlreadyRunningError ? EXIT_ALREADY_RUNNING : 1);
  });
}
