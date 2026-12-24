import { Check } from "lucide-react";
import { useNoOwnMachine } from "../../src/data/react";
import type { HostAppHost, HostAppTest } from "../../../shared/contracts";
import { Text } from "../../ui";
import { testWords } from "../github/AdminGithub";
import { useNow } from "../live";
import { Notice } from "../settings/parts";
import { withNext } from "./model";
import g from "../github/github.module.css";

/**
 * What the host's last test said and when; one that failed says what to do. `lacks`: it passed, and says which
 * permissions the host didn't give. `early`: the app isn't installed yet, so a no is only the next step.
 */
export function TestLine({ host, test, lacks = false, early = false }: { host: HostAppHost; test: HostAppTest | undefined; lacks?: boolean; early?: boolean }) {
  const nowMs = useNow(true, 60_000);
  const ours = useNoOwnMachine();
  if (test === undefined) return null;
  const said = test.ok ? test.said : withNext(host, test.said, ours);
  const { ok, text } = testWords({ ...test, said }, nowMs);
  if (!ok) return <Notice tone={early ? "warning" : "danger"}>{early ? said : text}</Notice>;
  if (lacks) return <Notice tone="warning">{text}</Notice>;
  return (
    <div role="status">
      <Text size="sm" tone="success" className={g.tested}>
        <Check size={14} aria-hidden />
        {text}
      </Text>
    </div>
  );
}
