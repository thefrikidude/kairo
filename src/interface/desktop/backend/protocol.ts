import { createInterface } from "node:readline";
import { createDesktopRuntime } from "./index.js";
import { parseRequest } from "./request-protocol.js";

function output(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

const input = createInterface({ input: process.stdin });
const runtime = await createDesktopRuntime((event, payload) => output({ event, payload }), {
  probe: true,
});

try {
  await runtime.ready;
  output({ event: "ready", payload: undefined });
} catch (error) {
  output({ event: "ready_error", payload: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
}

input.on("line", (line) => {
  const request = parseRequest(line);
  if (!request) return;
  void runtime.dispatch(request).then(
    (result) => output({ id: request.id, result }),
    (error: unknown) =>
      output({ id: request.id, error: error instanceof Error ? error.message : String(error) }),
  );
});

input.on("close", () => {
  void runtime.close();
});
