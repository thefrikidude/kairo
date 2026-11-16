import type { AcpCommand } from "./acp-session.js";

/**
 * A slash command Kairo provides itself, for an agent that does not list it over ACP. It changes
 * one of the agent's settings, so nothing is sent to the agent.
 */
export type LocalCommand = {
  name: string;
  description: string;
  /** The agent setting (config option id) this command changes, and the value it sets. */
  configId: string;
  value: string;
  /** How the change is reported in the chat, for example "Plan mode". */
  label: string;
};

/**
 * What is specific to one agent: how to start its ACP adapter, and commands Kairo adds because the
 * adapter leaves them out. Agents with nothing special have no profile entry for the extras.
 */
export type AgentProfile = {
  command(path?: string, installed?: string): AcpCommand;
  localCommands?: LocalCommand[];
};

const claude: AgentProfile = {
  command(path, installed) {
    const env: NodeJS.ProcessEnv = path ? { PATH: path } : {};
    // Tests and the verify harness point this at the fixture agent instead of a real adapter.
    const override = process.env.KAIRO_ACP_AGENT;
    if (override) {
      const [command, ...args] = JSON.parse(override) as string[];
      if (command) return { command, args, env };
    }
    // Pinned so a new adapter release cannot change behaviour under us.
    const args = ["-y", "@agentclientprotocol/claude-agent-acp@0.107.0"];
    // The adapter bundles its own ~330 MB Claude binary. With Claude already installed, run that
    // one instead and skip downloading the bundled copy.
    if (installed)
      return {
        command: "npx",
        args,
        env: { ...env, CLAUDE_CODE_EXECUTABLE: installed, npm_config_omit: "optional" },
      };
    return { command: "npx", args, env };
  },
  // In Claude's terminal these are mode switches (/plan and so on); the adapter leaves them out of
  // its command list because the mode is a setting over ACP. Bypass permissions is left out on
  // purpose: it should be a deliberate choice in the mode picker, not a typed shortcut.
  localCommands: [
    {
      name: "plan",
      description: "Switch to Plan mode",
      configId: "mode",
      value: "plan",
      label: "Plan mode",
    },
    {
      name: "auto",
      description: "Switch to Auto mode",
      configId: "mode",
      value: "auto",
      label: "Auto mode",
    },
    {
      name: "accept-edits",
      description: "Switch to Accept edits mode",
      configId: "mode",
      value: "acceptEdits",
      label: "Accept edits mode",
    },
    {
      name: "manual",
      description: "Switch to Manual mode (ask before each action)",
      configId: "mode",
      value: "default",
      label: "Manual mode",
    },
  ],
};

const codex: AgentProfile = {
  command(path) {
    const env: NodeJS.ProcessEnv = path ? { PATH: path } : {};
    const override = process.env.KAIRO_ACP_AGENT;
    if (override) {
      const [command, ...args] = JSON.parse(override) as string[];
      if (command) return { command, args, env };
    }
    // Pinned like the Claude adapter. @zed-industries/codex-acp is deprecated in favour of this one.
    return { command: "npx", args: ["-y", "@agentclientprotocol/codex-acp@2.6.0"], env };
  },
};

const profiles: Record<string, AgentProfile> = { claude, codex };

/** Agents Kairo can chat with over ACP, and how to start each one's ACP adapter. */
export function acpCommand(
  agentId: string,
  path?: string,
  installed?: string,
): AcpCommand | undefined {
  return profiles[agentId]?.command(path, installed);
}

/** Commands Kairo adds for this agent. Most agents have none. */
export function localCommands(agentId: string): LocalCommand[] {
  return profiles[agentId]?.localCommands ?? [];
}
