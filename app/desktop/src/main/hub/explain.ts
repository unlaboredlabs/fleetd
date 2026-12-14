// Why the hub link failed, in plain words with what to do about it. A WebSocket only reports a close code (1006 for
// nearly everything), so the cause comes from the socket error that preceded the close.

/** The socket error behind a close: Node's error code (ECONNREFUSED, CERT_HAS_EXPIRED…) and message. */
export interface SocketError {
  readonly code?: string | undefined;
  readonly message: string;
}

export interface Loss {
  /** One sentence, no final period (other screens append their own punctuation). */
  readonly reason: string;
  readonly fix: string;
}

/** `host:port` from the hub address, as people typed it. */
export const hubHost = (hub: string): string => {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(hub) ? hub : `http://${hub}`);
    return url.host;
  } catch {
    return hub;
  }
};

/** A tailnet address (Tailscale's 100.64.0.0/10 or a *.ts.net name): reaching it needs Tailscale up here. */
const onTailnet = (host: string): boolean => {
  const name = host.replace(/:\d+$/u, "").replace(/^\[|\]$/gu, "");
  if (name.endsWith(".ts.net")) return true;
  const v4 = /^100\.(\d+)\.\d+\.\d+$/u.exec(name);
  return v4?.[1] !== undefined && Number(v4[1]) >= 64 && Number(v4[1]) <= 127;
};

const RECONNECTS = "The app reconnects by itself.";

const unreachable = (host: string, cause: string): Loss => ({
  reason: `${host} doesn't answer (${cause})`,
  fix: onTailnet(host)
    ? "Check Tailscale is connected on this computer and on the workspace's machine, and that the machine is awake."
    : "Check the workspace's machine is on and awake, and that this computer is on a network that can reach it.",
});

/**
 * A fleetd cloud workspace: no machine, address, port or `fleetd doctor` of the person's own to check. Only a restart,
 * or the workspace closing the link with its own words, is said as for any workspace.
 */
const CLOUD: Loss = {
  reason: "Can't reach fleetd's cloud",
  fix: "Check this computer's internet connection. If it's working, see https://status.fleetd.dev for fleetd's own status. The app reconnects by itself.",
};
const forCloud = (loss: Loss): Loss => (/^The workspace (is restarting|closed the connection)/u.test(loss.reason) ? loss : CLOUD);

const TLS = /^(CERT_|ERR_TLS_|ERR_SSL_|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT_IN_CHAIN$|UNABLE_TO_(GET|VERIFY)_|EPROTO$)/u;

/**
 * From the socket error, or the close code when there was none. `wasOpen`: the link had connected first. `known`: the
 * app was connected to this hub a moment ago, so its address is right: no fix sends the person to check it. `cloud`: a
 * fleetd cloud workspace (forCloud).
 */
export const explainLoss = (hub: string, code: number, reason: string, error: SocketError | undefined, wasOpen: boolean, known = false, cloud = false): Loss => {
  const loss = lossOf(hub, code, reason, error, wasOpen, known);
  return cloud ? forCloud(loss) : loss;
};

const lossOf = (hub: string, code: number, reason: string, error: SocketError | undefined, wasOpen: boolean, known: boolean): Loss => {
  const host = hubHost(hub);
  const errCode = error?.code ?? "";
  switch (errCode) {
    case "ECONNREFUSED":
      return {
        reason: `Nothing is listening at ${host}`,
        fix: `Start the workspace on that machine (\`fleetd doctor\` there says why it's down)${known ? "." : ", or check the address and port."}`,
      };
    case "ENOTFOUND":
    case "EAI_AGAIN":
    case "EAI_NONAME":
      return {
        reason: `${host.replace(/:\d+$/u, "")} can't be found`,
        fix: onTailnet(host)
          ? "Check Tailscale is connected on this computer; names on your Tailscale network only work while it is."
          : known
            ? "Check this computer is on a network that can reach the workspace."
            : "Check the workspace address for typos, and that this computer is on the same network as the workspace.",
      };
    case "ETIMEDOUT":
    case "EHOSTUNREACH":
    case "ENETUNREACH":
    case "EHOSTDOWN":
      return unreachable(host, errCode === "ETIMEDOUT" ? "timed out" : "no route to it");
    case "ECONNRESET":
    case "EPIPE":
      return {
        reason: `${host} cut the connection`,
        fix: `The workspace may have restarted, or a proxy or firewall is dropping it. ${RECONNECTS}`,
      };
  }
  if (TLS.test(errCode)) {
    return {
      reason: `The secure connection to ${host} failed (${error?.message ?? errCode})`,
      fix: "If the workspace serves plain HTTP, use an http:// address. Otherwise its certificate isn't one this computer trusts.",
    };
  }
  // Node's HTTP parser (HPE_…: "Parse Error: Expected HTTP/…"): something answered that doesn't speak HTTP at all, most
  // often another program that took the hub's port.
  if (errCode.startsWith("HPE_")) {
    return {
      reason: `Something other than a fleetd workspace answered at ${host}`,
      fix: known
        ? "Another program may have taken the workspace's port. Run `fleetd doctor` on the workspace's machine."
        : "Check the address and port. If they're your workspace's, another program may have taken its port: run `fleetd doctor` on the workspace's machine.",
    };
  }
  const status = /Unexpected server response: (\d+)/u.exec(error?.message ?? "")?.[1];
  if (status !== undefined) {
    return status.startsWith("5")
      ? { reason: `${host} answered with a server error (HTTP ${status})`, fix: "A proxy in front of the workspace may be down. Run `fleetd doctor` on the workspace." }
      : {
          reason: `${host} answered, but not as a fleetd workspace (HTTP ${status})`,
          fix: "Check the address and port. If it is your workspace, update it with `fleetd update` on that machine.",
        };
  }
  if (/handshake has timed out/iu.test(error?.message ?? "")) return unreachable(host, "timed out");
  // A restart, said whatever words came with it ("updating to <build>" names a raw build, which says nothing here).
  // No imports: the fixtures' build runs this file as it is.
  if (code === 1001 || code === 1012) {
    return {
      reason: reason.startsWith("updating to ") ? "The workspace is restarting into a new build" : "The workspace is restarting or shutting down",
      fix: `${RECONNECTS} If it doesn't come back, run \`fleetd doctor\` on the workspace.`,
    };
  }
  if (reason !== "") return { reason: `The workspace closed the connection: ${reason.replace(/\.$/u, "")}`, fix: RECONNECTS };
  switch (code) {
    case 1011:
      return { reason: "The workspace hit an internal error", fix: "Run `fleetd doctor` on the workspace; its log has the details." };
  }
  if (wasOpen) return { reason: `The connection to ${host} dropped`, fix: `The workspace may have restarted, or the network changed. ${RECONNECTS}` };
  if (error !== undefined) {
    return { reason: `Can't connect to ${host}: ${error.message.replace(/\.$/u, "")}`, fix: `Check the workspace is running (\`fleetd doctor\` on the workspace)${known ? "." : " and the address is right."}` };
  }
  return { reason: `The connection to ${host} ended`, fix: RECONNECTS };
};

/**
 * The app gave up on a link itself: the hub never finished connecting, or went silent. `opened`: the WebSocket upgrade
 * had gone through, so something did answer at the address; `known` as explainLoss's. Only a hub never connected to,
 * or failing a long while, that answered and still never finished is said to be maybe the wrong service or too old.
 */
export const explainAbandon = (hub: string, why: "not-ready" | "silent", opened = true, known = false, cloud = false): Loss =>
  cloud ? CLOUD : abandonOf(hub, why, opened, known);

const abandonOf = (hub: string, why: "not-ready" | "silent", opened: boolean, known: boolean): Loss => {
  const host = hubHost(hub);
  if (why === "silent") {
    return {
      reason: `${host} stopped answering`,
      fix: onTailnet(host)
        ? `The workspace's machine may be asleep, or Tailscale dropped. ${RECONNECTS}`
        : `The workspace's machine may be asleep or off the network. ${RECONNECTS}`,
    };
  }
  if (known) {
    return {
      reason: `${host} didn't answer in time`,
      fix: onTailnet(host) ? `Tailscale may still be coming back on this computer. ${RECONNECTS}` : `The network may still be coming back. ${RECONNECTS}`,
    };
  }
  if (!opened) return unreachable(host, "timed out");
  return {
    reason: `${host} accepted the connection but never finished it`,
    fix: "Check the address is your fleetd workspace's (not another service on that port), and update the workspace with `fleetd update` if it's old.",
  };
};
