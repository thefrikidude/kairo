import type { ChatEvent } from "../../domain/chat.js";

export const INTERRUPTED_NOTICE =
  "The reply was cut off because Kairo's backend stopped. Send your message again to continue.";

/**
 * Whether the last message a person sent never got an outcome. Called when the backend starts,
 * when no turn can be running, so a turn with no agent reply and no error recorded was lost to a
 * crash or a kill. The "Sent … the conversation so far" notice is the handoff's, not an outcome.
 */
export function endsUnanswered(events: readonly ChatEvent[]): boolean {
  let last = -1;
  for (let index = events.length - 1; index >= 0; index--)
    if (events[index]!.kind === "user") {
      last = index;
      break;
    }
  if (last === -1) return false;
  return !events.slice(last + 1).some((event) => {
    if (event.kind === "agent") return true;
    return event.kind === "notice" && !event.text.startsWith("Sent ");
  });
}
