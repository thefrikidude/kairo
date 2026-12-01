/** Agent CLI catalog entry; installed CLIs can be selected as chat agents or detected in shells. */
export type TerminalAgentDefinition = {
  id: string;
  name: string;
  commands: readonly string[];
  args: readonly string[];
  homepage: string;
  requiredCommands?: readonly string[];
  env?: Readonly<Record<string, string>>;
};

export type TerminalAgentInfo = TerminalAgentDefinition & {
  installed: boolean;
  executable?: string;
  unavailableReason?: string;
};
