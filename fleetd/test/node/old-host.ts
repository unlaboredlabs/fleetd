// A session host as fleetd shipped it before `Registration.boundaryJoins`, for `claude_steer.test.ts`: a `boundary`
// message goes to Claude with `priority: "now"`, which cuts the running turn's calls. The test takes the flag out of
// host.json itself.
import { StreamMapper } from "../../src/node/runner/host/mapper.ts";
import { main } from "../../src/cli/index.ts";

const send = StreamMapper.prototype.send;
StreamMapper.prototype.send = function (runId, text, mode, now) {
  return send.call(this, runId, text, mode, now).map((line) => (mode === "boundary" && line.type === "user" ? { ...line, priority: "now" } : line));
};
main(process.argv.slice(2)).then((code) => process.exit(code));
