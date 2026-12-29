// The train's read of a job's log: GitHub answers with a 302 to a signed address on another host, which gets the
// request with none of our headers. The address is a secret while it lives, so no error says it. No database.
import { afterAll, beforeEach, expect, test } from "bun:test";
import type { Service } from "../../src/area.ts";
import { BODY_MAX_BYTES } from "../../src/github/client.ts";
import { afterMergeGithub, trainGithub } from "../../src/train/github.ts";
import { GithubUnavailable } from "../../src/train/host.ts";
import { failedTests } from "../../src/train/reruns.ts";
import { logs, SIGNATURE, TOKEN } from "./log_standin.ts";

const clock = { now: () => Date.UTC(2031, 4, 6, 7, 8, 9) };
const service = { clock, config: { baseDomain: "fleetd.test" } } as unknown as Service;
type Said = ReturnType<Parameters<typeof logs>[1]>;
let said: Said = "";
const at = logs(clock, () => said);
at.reach(service);
afterAll(() => at.stop());
beforeEach(() => {
  at.stored.length = 0;
  at.asked.length = 0;
});

const readers = { "a pull request's checks": trainGithub(at.open), "the watch after a merge": afterMergeGithub(at.open) };
const LOG = "2031-05-06T07:08:09.1234567Z (fail) parser > reads a header [12.00ms]\n2031-05-06T07:08:10.1234567Z ##[error]Process completed with exit code 1.\n";

for (const [who, github] of Object.entries(readers)) {
  const read = () => github.jobLog(service, "t1", "acme/web", 7) as Promise<string>;
  /** What a refused read says, with the token and the signed address nowhere in it. */
  const refused = async (): Promise<Error> => {
    const error = await read().then(() => undefined, (e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    const all = `${Bun.inspect(error)} ${JSON.stringify(error)} ${error!.stack} ${Bun.inspect(error!.cause)}`;
    for (const secret of [TOKEN, SIGNATURE, "/t1/7"]) expect(all).not.toContain(secret);
    return error!;
  };

  test(`${who}: a log GitHub redirects to is read from the other host, which gets none of our headers`, async () => {
    said = LOG;
    expect(await read()).toBe(LOG);
    expect(failedTests(await read())).toEqual(["parser > reads a header"]);
    expect(at.asked).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    expect(at.stored.map((r) => r.path)).toEqual(["/t1/7", "/t1/7"]);
    for (const { headers } of at.stored) expect(Object.keys(headers).filter((name) => name !== "host" && name !== "connection")).toEqual([]);
  });

  test(`${who}: a log that can't be read is an error, never an empty log, and says no secret`, async () => {
    said = { host: () => new Response(`<Error>${SIGNATURE}</Error>`, { status: 403 }) };
    expect((await refused()).message).toBe("the log's host answered 403");
    // A second redirect is not followed: GitHub's storage answers with the log itself.
    said = { host: () => new Response(null, { status: 302, headers: { location: `http://127.0.0.1:1/?sig=${SIGNATURE}` } }) };
    expect((await refused()).message).toBe("the log's host answered 302");
    said = { host: () => new Response(new Uint8Array(BODY_MAX_BYTES + 1)) };
    expect((await refused()).message).toBe("the log is over 32 MiB: fleetd doesn't read it whole");
    // GitHub's own refusals keep its words: an expired log, and its API down.
    said = { api: () => Response.json({ message: "Gone" }, { status: 410 }) };
    expect((await refused()).message).toBe("GitHub refused (410): Gone");
    said = { api: () => new Response("{}", { status: 502 }) };
    expect(await refused()).toBeInstanceOf(GithubUnavailable);
    said = { api: () => new Response(LOG) };
    expect((await refused()).message).toBe("GitHub answered 200 without the log's address");
    // A renamed repository's redirect is on the API itself, and no log's address.
    said = { api: () => Response.json({ message: "Moved Permanently" }, { status: 301, headers: { location: "https://api.example.test/repositories/1" } }) };
    expect((await refused()).message).toBe("GitHub refused (301): Moved Permanently");
  });
}

test("a log's address must be https and public, but for a GitHub on http, which only a test has", async () => {
  const location = (address: string) => ({ api: () => new Response(null, { status: 302, headers: { location: address } }) });
  const https = trainGithub(async (...args) => {
    const at_ = (await at.open(...args))!;
    const { send } = at_.github;
    // The same GitHub, by an https address of its API.
    const github = Object.assign(Object.create(at_.github), { endpoints: { api: "https://api.github.test", web: "" }, send: (method: string, url: string, ...rest: [never]) => send.call(at_.github, method, url.replace("https://api.github.test", at_.github.endpoints.api), ...rest) });
    return { ...at_, github };
  });
  said = LOG;
  await expect(https.jobLog(service, "t1", "acme/web", 7)).rejects.toThrow("the log's address isn't https");
  for (const bad of ["file:///etc/passwd", "not an address", "http://10.0.0.1/log"]) {
    said = location(bad);
    await expect(https.jobLog(service, "t1", "acme/web", 7)).rejects.toThrow("the log's address isn't https");
  }
  said = location("https://10.0.0.1/log");
  await expect(https.jobLog(service, "t1", "acme/web", 7)).rejects.toThrow("the log's host couldn't be read (address)");
  expect(at.stored).toEqual([]);
});
