// What a run's failure says in the words of what refused it: a Stop its session outlived, a key with no money left.

/** The host's answer to a Stop its claude outlived. */
export const DID_NOT_STOP = "the agent did not stop";

/** Anthropic's words for a key whose account has no prepaid credit left (its 400 invalid_request_error). */
export const CREDIT_REFUSED = /credit balance is too low/i;
/** OpenAI's for a key whose account has no quota left (its 429 insufficient_quota). */
const QUOTA_REFUSED = /insufficient_quota|exceeded your current quota/i;

/** The reason a run's failure names, when its provider refused the key for the account's money: undefined otherwise. */
export const providerReason = (message: string | undefined): string | undefined =>
  message === undefined ? undefined : CREDIT_REFUSED.test(message) || QUOTA_REFUSED.test(message) ? "its key is out of credit" : undefined;
