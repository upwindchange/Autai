/**
 * Best-effort provider session header. The AI SDK middleware in `Provider`
 * stamps `x-session-id` on every provider HTTP request from this module-level
 * value. Simple chat sets it to the thread id; backend agent workers set a
 * fresh per-run id so agent history never shares a chat thread's id. It is
 * intentionally a single process-wide slot: concurrent runs may overwrite each
 * other and the value resets on restart — acceptable for a placeholder
 * correlation id.
 */

import { randomUUID } from "node:crypto";

let currentSessionId: string | null = null;
const fallbackSessionId = randomUUID();

export function setProviderSessionId(
  sessionId: string | null | undefined,
): void {
  if (sessionId) currentSessionId = sessionId;
}

/** Use a fresh id for a backend agent-worker run. */
export function setProviderAgentSessionId(): void {
  currentSessionId = randomUUID();
}


export function providerSessionHeaders(): Record<string, string> {
  return { "x-session-id": currentSessionId ?? fallbackSessionId };
}
