import { StringDecoder } from "node:string_decoder";
import type { Socket } from "node:net";

/**
 * Splits a socket's bytes into lines, and gives up on a peer whose line outgrows `maxBytes`.
 * node:readline buffers a whole line before the caller sees it, so a peer that never sends a
 * newline could grow the daemon's memory without bound.
 */
export function readLines(
  socket: Socket,
  maxBytes: number,
  onLine: (line: string) => void,
  onTooLong: () => void,
): void {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  socket.on("data", (chunk: Buffer) => {
    rest += decoder.write(chunk);
    let newline = rest.indexOf("\n");
    while (newline !== -1) {
      const line = rest.slice(0, newline).replace(/\r$/, "");
      rest = rest.slice(newline + 1);
      if (line.length > maxBytes) return onTooLong();
      if (line) onLine(line);
      newline = rest.indexOf("\n");
    }
    if (rest.length > maxBytes) onTooLong();
  });
}
