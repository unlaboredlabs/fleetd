import type { Call, PickedSignIn, VaultImportCandidate } from "./contracts";
import { onSite } from "./contracts/vaultSite";

export type { PickedSignIn };
export type SignInPicker =
  | { step: "searching" | "connecting" | "importing" }
  | { step: "connect"; problem?: string }
  | { step: "choose"; items: VaultImportCandidate[] }
  | { step: "code"; itemId: string; title: string }
  | { step: "failed"; problem: string };

export const PICK_NOTE = "Choosing a login saves it to the team vault and signs you in.";
export const CONNECT_NOTE = "Paste a 1Password service account token that can read only the vault you want to share with fleetd.";
export const SERVICE_ACCOUNTS = "https://start.1password.com/developer-tools/infrastructure-secrets/serviceaccount/";
const options = { timeoutMs: 240_000 };
const searchProblem = "Couldn’t search 1Password. Check your connection or enter the login by hand.";

async function searchLogins(call: Call, domain: string): Promise<SignInPicker> {
  const account = await call("onepassword_get", {});
  if (!account.ok) return { step: "failed", problem: searchProblem };
  if (!account.output.token) return { step: "connect" };
  const found = await call("vault_import_search", { query: domain, kinds: ["login"] }, options);
  if (!found.ok || found.output.error) return { step: "connect", problem: "Couldn’t search 1Password. Try connecting again or enter the login by hand." };
  const items = found.output.items.filter((item) => item.kind === "login" && item.sites?.some((site) => onSite(domain, site)));
  return { step: "choose", items };
}

async function connectLogins(call: Call, domain: string, value: string, connect: (token: string) => Promise<boolean>): Promise<SignInPicker> {
  const token = value.trim().replace(/^["']|["']$/gu, "");
  if (!token.startsWith("ops_") || token.length === 4 || /\s/u.test(token) || token.includes("\0")) return { step: "connect", problem: "Paste a service account token starting with ops_." };
  if (!(await connect(token))) return { step: "connect", problem: "Couldn’t connect. Check the token and that a computer is online." };
  return searchLogins(call, domain);
}

async function pickLogin(call: Call, ref: string, asksCode: boolean): Promise<SignInPicker | PickedSignIn> {
  const imported = await call("vault_import", { refs: [ref] }, options);
  const item = imported.ok ? imported.output.items[0] : undefined;
  if (!item || item.kind !== "login") return { step: "failed", problem: "Couldn’t import that login. Try another or enter it by hand." };
  if (asksCode && !item.meta.fields?.includes("totp")) return { step: "code", itemId: item.itemId, title: item.label };
  return { onePasswordItemId: item.itemId };
}

export function loginPicker(input: {
  call: Call;
  domain: string;
  asksCode: boolean;
  connect: (token: string) => Promise<boolean>;
  update: (picker: SignInPicker | undefined) => void;
  submit: (picked: PickedSignIn) => void;
}) {
  const run = async (step: "searching" | "connecting" | "importing", action: () => Promise<SignInPicker | PickedSignIn>) => {
    input.update({ step });
    try {
      const result = await action();
      if ("step" in result) input.update(result);
      else {
        input.update(undefined);
        input.submit(result);
      }
    } catch {
      input.update({ step: "failed", problem: "Couldn’t reach 1Password. Try again or enter the login by hand." });
    }
  };
  return {
    search: () => run("searching", () => searchLogins(input.call, input.domain)),
    connect: (value: string) => run("connecting", () => connectLogins(input.call, input.domain, value, input.connect)),
    pick: (ref: string) => run("importing", () => pickLogin(input.call, ref, input.asksCode)),
  };
}
