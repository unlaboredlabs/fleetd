import { MAX_SECRET_BYTES } from "../shared/jobs.ts";
import { seal } from "../shared/sealed_box.ts";
import { readSecretFile } from "./agent_mcp/store.ts";

export function sealJobFile(file: string, roots: string[], sealTo: unknown): string {
  if (typeof sealTo !== "string" || Buffer.from(sealTo, "base64").length !== 32) throw new Error("The workspace sent no key for the job.");
  const bytes = readSecretFile(file, roots, "the allowed job directories", MAX_SECRET_BYTES);
  try {
    return Buffer.from(seal(Buffer.from(sealTo, "base64"), bytes)).toString("base64");
  } finally {
    bytes.fill(0);
  }
}
