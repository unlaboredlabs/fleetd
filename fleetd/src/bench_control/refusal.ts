type RefusalCode = "body" | "assignment_mismatch" | "deadline_too_close" | "scope_connection" | "scope_certificate" | "observe_receipt" |
  "observe_certificate" | "receipt_clock" | "supervisor_verification" | "record_acknowledgement" | "already_used" | "certificate";

/** Which check refused. differenceMs, on a clock check, is the other clock minus this one. */
export class Refusal extends Error {
  constructor(readonly code: RefusalCode, readonly differenceMs?: number) { super(code); }
}

/** Names the check `run` makes. The original error is dropped: it may quote private input. */
export async function checking<T>(code: RefusalCode, run: () => T | Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) { throw error instanceof Refusal ? error : new Refusal(code); }
}

/** Whether a TLS connection failed on a certificate, by Node's error codes (CERT_NOT_YET_VALID, UNABLE_TO_VERIFY_LEAF_SIGNATURE). */
export const certificateRefused = (error?: unknown) =>
  /CERT|ISSUER|SIGNATURE/.test(String((error as { code?: unknown } | undefined)?.code));
