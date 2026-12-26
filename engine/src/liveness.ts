// How long the instances wait on one another, in one place: a lease's length, its holder's fence, and when an instance
// counts as dead. They depend on each other: another instance takes a holder's team once its lease ran out or its
// instance is dead, so a holder cut off from the database must have let its teams go (its fence) before either
// happens elsewhere. Never two holders at work for one team.
//
// The lease has room for a database that answers nobody for a while, the fence comes well inside it, and an instance is
// dead only a beat after its fence.

/** How often an instance refreshes its row and renews its leases. */
export const BEAT_MS = 5_000;
/** How far ahead a renewal holds a team for its holder. */
export const LEASE_MS = 45_000;
/** A holder that couldn't renew for this long lets its teams go, on a timer of its own: well inside LEASE_MS. */
export const FENCE_MS = 30_000;
/** An instance not seen for this long is dead to the others, and so are the links it held: a beat past its fence. */
export const DEAD_SECONDS = (FENCE_MS + BEAT_MS) / 1000;
