// The accounts host forwards a self-hosted sign-in to the workspace's /oauth/callback. The shared returnResponse
// checks that /oauth/return/{workspace} names the same workspace as the OAuth state. Older registrations use
// /oauth/return with the state alone. The query carries a one-time code, so keep and log nothing. A failure answers
// a fixed page and is never thrown to the instance's request log.
import { returnResponse } from "fleetd/shared/oauth_return";

const FAILED =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sign-in failed · fleetd</title></head>' +
  "<body><main><h1>Sign-in failed</h1><p>Start the sign-in again from fleetd.</p></main></body></html>";

/** The page's answer to `url`; `forward` is fleetd's own, a test's stand-in throws. */
export function oauthReturn(url: URL, forward: (url: URL) => Response = returnResponse): Response {
  try {
    return forward(url);
  } catch {
    return new Response(FAILED, {
      status: 400,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'" },
    });
  }
}
