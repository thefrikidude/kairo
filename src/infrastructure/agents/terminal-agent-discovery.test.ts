import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TerminalAgentDiscovery } from "./terminal-agent-discovery.js";
import { terminalAgentCatalog } from "./terminal-agent-catalog.js";

test("full CLI catalog uses installation aliases, requires dependencies and discovers executables", async () => {
  const home = await mkdtemp(join(tmpdir(), "kairo-cli-discovery-"));
  const bin = join(home, "bin");
  await mkdir(bin);
  const add = async (name: string) => {
    await writeFile(join(bin, name), "#!/bin/sh\nexit 0\n");
    await chmod(join(bin, name), 0o755);
  };
  const discovery = new TerminalAgentDiscovery({ path: bin, home, systemDirs: [] });
  try {
    await add("cbc");
    await add("dst");
    await mkdir(join(bin, "codex")); // An executable directory is not an installed CLI.
    let agents = await discovery.refresh();
    assert.equal(agents.length, 45);
    assert.equal(new Set(agents.map((agent) => agent.id)).size, 45);
    assert.ok(terminalAgentCatalog.every((agent) => agent.homepage.startsWith("https://")));
    assert.equal(agents.find((agent) => agent.id === "codebuddy")!.executable, join(bin, "cbc"));
    assert.equal(agents.find((agent) => agent.id === "dsh")!.installed, false);
    assert.equal(agents.find((agent) => agent.id === "codex")!.installed, false);
    await add("dsh");
    agents = await discovery.refresh();
    assert.equal(agents.find((agent) => agent.id === "dsh")!.installed, true);
    await rm(join(bin, "cbc"));
    agents = await discovery.refresh();
    assert.equal(agents.find((agent) => agent.id === "codebuddy")!.installed, false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("CLI catalog entries never pass bypass or trust flags by default", () => {
  assert.equal(
    terminalAgentCatalog.find((agent) => agent.id === "claude-agent-teams")!.commands[0],
    "claude",
  );
  assert.ok(
    !terminalAgentCatalog.some((agent) =>
      agent.args.some((arg) => arg.includes("bypass") || arg.includes("trust")),
    ),
  );
});
