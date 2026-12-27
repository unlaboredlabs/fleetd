// The file's key made and opened off the event loop (src/transfer/kdf.ts) is the package's (fleetd/hub/transfer/seal):
// a key either makes opens with the other, at fleetd export's own cost, while the instance's other work runs.
import { expect, test } from "bun:test";
import { newSecrets as packageNew, openSecrets as packageOpen } from "fleetd/hub/transfer/seal";
import type { Service } from "../../src/area.ts";
import { newSecrets, openSecrets } from "../../src/transfer/kdf.ts";

const PASS = "correct horse battery staple";
/** An instance's state is keyed by its service; these functions use nothing else of it. */
const service = {} as Service;

test("a key made here opens with the package's, and one the package made opens here", async () => {
  const ours = await newSecrets(service, PASS, 1024);
  expect(packageOpen(ours.secrets, PASS)).toEqual(ours.key);
  const theirs = packageNew(PASS, 1024);
  expect(await openSecrets(service, theirs.secrets, PASS)).toEqual(theirs.key);
  expect(await openSecrets(service, theirs.secrets, "not the passphrase")).toBeNull();
});
