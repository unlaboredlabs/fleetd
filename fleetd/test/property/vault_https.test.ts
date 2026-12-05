// A value from the vault (or 1Password) is typed only over https, on its own site (the invariant hunt's counterexample
// 3): the node's last check before typing read the host alone, so a page on http://github.com, or a form on the right
// page that sends to http://<the same host>, got a github.com login typed in. The hub refuses a fill asked for on an
// http page (hub/vault/calls.ts pageHost), but the page can drop to http, or its form point there, after it asked.
// Property tests: the node's own host reading agrees with WHATWG URL (as Chrome reads an address), however tricky the
// address, and nothing but https is typed into or sent to.
import { expect, test } from "bun:test";
import fc from "fast-check";
import { typingRefusal } from "../../src/node/browser/credentials.ts";
import { hostOf } from "../../src/node/browser/logins.ts";
import { onSite, onSites } from "../../src/node/browser/vault.ts";
import { check } from "./fc.ts";

/** What WHATWG URL says `s`'s host is: undefined when it parses as no URL with a host. */
function whatwgHost(s: string): string | undefined {
  try {
    const h = new URL(s).hostname;
    return h ? h.replace(/^\[(.*)\]$/, "$1").toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** Pieces an address is made of, the ones URL parsers have read differently among them. */
const PIECES = [
  "github.com", "evil.com", "GitHub.COM", "sub.", "a", ".", "..", "@", ":", "\\", "/", "//", "?", "#", "%2e", "%40", "%5c", "443", ":443",
  "[::1]", "127.0.0.1", "0x7f.1", "2130706433", "xn--80ak6aa92e.com", "é", "。", "．", " ", "\t", "\n", "user", "pass", "localhost", ";", "&",
];
const SCHEMES = ["https", "http", "HTTPS", "Https", "ws", "wss", "ftp", "file", "javascript", "data", "blob", "about", "chrome", "chrome-error", "foo", ""];
const SEPARATORS = ["://", ":", ":/", ":\\\\", ":\\/", "://\\", ":///", "", "//"];

const pieced = fc.array(fc.constantFrom(...PIECES), { maxLength: 8 }).map((p) => p.join(""));
/** Addresses as a page, a frame, a form's action or a person typing an item's site may give them. */
const address = fc.oneof(
  fc.tuple(fc.constantFrom(...SCHEMES), fc.constantFrom(...SEPARATORS), pieced, pieced).map(([s, sep, a, p]) => `${s}${sep}${a}${p}`),
  fc.string({ unit: fc.constantFrom(..."aZ.:/\\@?#[]%-_ \t09".split(""), "é", "。"), maxLength: 30 }),
  fc.webUrl({ withQueryParameters: true, withFragments: true }),
);

test("the node reads an address's host as WHATWG URL does, a look-alike with a backslash or a user part included", () => {
  // The hunt's example: Chrome goes to evil.com, a host-only reading of the text after the last @ said github.com.
  expect(hostOf("https://evil.com\\@github.com")).toBe("evil.com");
  expect(hostOf("https://evil.com\\@github.com")).toBe(new URL("https://evil.com\\@github.com").hostname);
  expect(hostOf("https://github.com@evil.com/")).toBe("evil.com");
  expect(hostOf("https:github.com")).toBe("github.com");
  expect(hostOf("HTTPS://GitHub.COM./x")).toBe("github.com.");
  expect(hostOf("https://[::1]:8443/")).toBe("::1");
  // An item's site as a person writes it, with no scheme.
  expect(hostOf("github.com")).toBe("github.com");
  expect(hostOf("github.com:443/login")).toBe("github.com");
  expect(hostOf("about:blank")).toBeUndefined();
  expect(hostOf("")).toBeUndefined();
  check(
    fc.property(address, (s) => {
      const host = whatwgHost(s);
      if (host !== undefined) expect(hostOf(s)).toBe(host);
      // A site with no scheme reads as the https address it is.
      else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) expect(hostOf(s)).toBe(whatwgHost(`https://${s}`));
    }),
    { runs: 1000 },
  );
});

test("a vault item's sites take a page only over https, on its host or a subdomain as URL reads it", () => {
  for (const page of ["http://github.com/login", "HTTP://github.com/", "ws://github.com/", "http://user@github.com/", "github.com/login", "//github.com/"]) {
    expect(onSites(page, ["github.com"])).toBe(false);
  }
  expect(onSites("https://github.com/login", ["github.com"])).toBe(true);
  expect(onSites("https://evil.com\\@github.com/", ["github.com"])).toBe(false);
  check(
    fc.property(address, fc.constantFrom("github.com", "https://github.com/login", "sub.github.com", "me.github.io"), (page, site) => {
      let https = false;
      try {
        https = new URL(page).protocol === "https:";
      } catch {}
      const host = whatwgHost(page);
      expect(onSites(page, [site])).toBe(https && host !== undefined && onSite(host, site));
    }),
    { runs: 1000 },
  );
});

test("fill types into no page and sends to no form but over https, whatever its sites allow; a form that sends nothing over the network is filled but not submitted", () => {
  const anywhere = () => true;
  expect(typingRefusal("http://github.com/login", "", false, anywhere)).toContain("isn't https");
  expect(typingRefusal("https://github.com/login", "http://github.com/session", true, anywhere)).toContain("isn't https");
  expect(typingRefusal("https://github.com/login", "http://github.com/session", false, anywhere)).toContain("isn't https");
  expect(typingRefusal("https://github.com/login", "https://github.com/session", true, anywhere)).toBeUndefined();
  expect(typingRefusal("https://github.com/login", "", true, anywhere)).toBeUndefined();
  // A script-driven form sends nothing over the network: filled, but never submitted by the node.
  expect(typingRefusal("https://github.com/login", "javascript:void(0)", false, anywhere)).toBeUndefined();
  expect(typingRefusal("https://github.com/login", "about:blank", false, anywhere)).toBeUndefined();
  expect(typingRefusal("https://github.com/login", "javascript:void(0)", true, anywhere)).toContain("not an https one");
  expect(typingRefusal("https://github.com/login", "ws://github.com/", false, anywhere)).toContain("isn't https");
  // A page off the item's site, or a form sending elsewhere, as before.
  const github = (u: string) => onSites(u, ["github.com"]);
  expect(typingRefusal("https://evil.com/", "", false, github)).toBe("the page left the item's website");
  expect(typingRefusal("https://github.com/", "https://evil.com/steal", true, github)).toContain("not to the item's website");
  check(
    fc.property(address, fc.oneof(fc.constant(""), address), fc.boolean(), (page, action, submit) => {
      const https = (u: string) => {
        try {
          return new URL(u).protocol === "https:";
        } catch {
          return false;
        }
      };
      const offNetwork = (u: string) => {
        try {
          return ["javascript:", "about:", "data:", "blob:"].includes(new URL(u).protocol);
        } catch {
          return false;
        }
      };
      const actionOk = action === "" || https(action) || (!submit && offNetwork(action));
      expect(typingRefusal(page, action, submit, anywhere) === undefined).toBe(https(page) && actionOk);
    }),
    { runs: 1000 },
  );
});
