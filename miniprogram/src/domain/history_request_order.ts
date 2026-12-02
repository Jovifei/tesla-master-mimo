export type HistoryRequestOrder = { runtime: string; sequence: number }

// This token is local to one mini-program runtime and is never sent to the server.
const runtime = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
let sequence = 0

export function beginHistoryRequest(): HistoryRequestOrder {
  sequence += 1
  return { runtime, sequence }
}

export function isOlderHistoryRequest(previous: unknown, incoming: unknown): boolean {
  if (!previous || typeof previous !== 'object') return false
  const old = previous as Partial<HistoryRequestOrder>
  if (old.runtime !== runtime || typeof old.sequence !== 'number' || !Number.isSafeInteger(old.sequence)) return false
  // A snapshot from before this launch cannot supersede a response received during this launch.
  if (!incoming || typeof incoming !== 'object') return true
  const next = incoming as Partial<HistoryRequestOrder>
  return next.runtime !== runtime || typeof next.sequence !== 'number' || !Number.isSafeInteger(next.sequence) ||
    old.sequence > next.sequence
}
