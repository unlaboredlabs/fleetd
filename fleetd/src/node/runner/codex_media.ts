// Pictures and sounds in a request to OpenAI, checked last, after masking. Codex reads every picture itself and leaves
// out what it can't, so what breaks one is what happens after it; a sound it passes on as it is. Pure data work, so a
// box's service runs the same check (./codex_spec.ts re-exports it as `fleetd/box/codex`).

/** Why OpenAI would refuse the data at `url`; undefined for good data, or data that isn't in the request itself. */
function problem(url: string, picture: boolean): string | undefined {
  const data = /^data:[^,]*,/.exec(url);
  if (!data) return undefined;
  const base64 = url.slice(data[0].length);
  if (!base64) return "it is empty";
  if (base64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return "its data is broken or held a saved secret";
  if (!picture) return undefined;
  const bytes = Buffer.from(base64.slice(0, 16), "base64").toString("latin1");
  return /^(?:\x89PNG|\xff\xd8\xff|GIF8|RIFF[^]{4}WEBP)/.test(bytes) ? undefined : "it is not a PNG, JPEG, GIF or WebP";
}

/** Puts words in place of each picture or sound OpenAI would refuse: every later request carries it too, so one would
 * end the session for good. The words depend on its data alone, so the cached part of the prompt stays the same.
 * `refused`: hashes of the pictures the provider has refused before, for a limit of its own. */
export function withoutBrokenMedia<T>(value: T, refused?: ReadonlySet<number | bigint>): T {
  if (Array.isArray(value)) return value.map((item) => withoutBrokenMedia(item, refused)) as T;
  if (!value || typeof value !== "object") return value;
  const { type, image_url: image, audio_url: audio } = value as { type?: unknown; image_url?: unknown; audio_url?: unknown };
  const picture = type === "input_image";
  const url = picture ? image : type === "input_audio" ? audio : undefined;
  if (typeof url === "string") {
    const why = problem(url, picture) ?? (picture && refused?.size && refused.has(Bun.hash(url)) ? "the model's provider refused it" : undefined);
    const text = `[A ${picture ? "picture" : "sound"} was left out here because ${why}. You have not ${picture ? "seen" : "heard"} it.]`;
    return why ? { type: "input_text", text } as T : value;
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutBrokenMedia(item, refused)])) as T;
}

function pictures(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(pictures);
  if (!value || typeof value !== "object") return [];
  const { type, image_url: url } = value as { type?: unknown; image_url?: unknown };
  return type === "input_image" && typeof url === "string" ? [url] : Object.values(value).flatMap(pictures);
}

/** The picture in `input` that a provider's refusal is about: the one it points at (`sure`), else a guess: the largest
 * if it speaks of a size, or the newest, as the provider took those before it. Undefined when it's about no picture. */
export function refusedPicture(refusal: string, input: unknown): { url: string; sure: boolean } | undefined {
  if (!/image(?!_generation)/i.test(refusal)) return undefined;
  const at = /input\[(\d+)\]\.(content|output)\[(\d+)\]/.exec(refusal);
  const found = pictures(at ? (input as any)?.[at[1]!]?.[at[2]!]?.[at[3]!] : input);
  if (/large|big|size|exceed|limit|dimension/i.test(refusal)) found.sort((a, b) => a.length - b.length);
  const url = found.at(-1);
  return url === undefined ? undefined : { url, sure: !!at };
}
