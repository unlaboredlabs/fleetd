// The DMs' count as the chat's island says it: apart from model.ts, which loads with the DMs.

/** "8 DMs between agents", or nothing when there are none. */
export const countWords = (total: number | undefined): string | undefined =>
  total === undefined || total <= 0 ? undefined : `${total.toLocaleString("en-US")} ${total === 1 ? "DM" : "DMs"} between agents`;
