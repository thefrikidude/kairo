export type ModelChoice = { value: string; name: string };

/** "Opus 5.5" is the family Opus at version 5.5; Codex writes it the other way, "6 Luna". */
function parse(name: string): { family: string; version: number[] } | undefined {
  const after = /^([A-Za-z][\w -]*?)\s+(\d+(?:\.\d+)*)$/.exec(name);
  const before = /^(\d+(?:\.\d+)*)\s+([A-Za-z][\w -]*)$/.exec(name);
  const [family, version] = after ? [after[1], after[2]] : before ? [before[2], before[1]] : [];
  return family && version
    ? { family: family.toLowerCase(), version: version.split(".").map(Number) }
    : undefined;
}

function newer(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0];
    if (x !== y) return x > y;
  }
  return false;
}

/**
 * The models to list up front and the older ones for "More models": the newest version of each
 * family stays up front, as in Claude's own picker. Names that do not follow "Family version" stay
 * up front, except a generic "Default", which goes with the older ones.
 */
export function splitModels(values: ModelChoice[]): { main: ModelChoice[]; more: ModelChoice[] } {
  const newest = new Map<string, number[]>();
  for (const item of values) {
    const parsed = parse(item.name);
    const best = parsed && newest.get(parsed.family);
    if (parsed && (!best || newer(parsed.version, best))) newest.set(parsed.family, parsed.version);
  }
  const main: ModelChoice[] = [];
  const more: ModelChoice[] = [];
  for (const item of values) {
    const parsed = parse(item.name);
    const best = parsed && newest.get(parsed.family);
    const upFront = parsed
      ? !!best && !newer(best, parsed.version)
      : !/^default\b/i.test(item.name);
    (upFront ? main : more).push(item);
  }
  return { main, more };
}
