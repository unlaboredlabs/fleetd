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
 * `refused`: what the provider refuses for a limit of its own, as the hash of a picture or one place where it is. */
export function withoutBrokenMedia<T>(value: T, refused?: ReadonlySet<unknown>): T {
  if (Array.isArray(value)) return value.map((item) => withoutBrokenMedia(item, refused)) as T;
  if (!value || typeof value !== "object") return value;
  const { type, image_url: image, audio_url: audio } = value as { type?: unknown; image_url?: unknown; audio_url?: unknown };
  const picture = type === "input_image";
  const url = picture ? image : type === "input_audio" ? audio : undefined;
  if (typeof url === "string") {
    const why = problem(url, picture) ?? (picture && refused?.size && (refused.has(value) || refused.has(Bun.hash(url))) ? "the model's provider refused it" : undefined);
    const text = `[A ${picture ? "picture" : "sound"} was left out here because ${why}. You have not ${picture ? "seen" : "heard"} it.]`;
    return why ? { type: "input_text", text } as T : value;
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutBrokenMedia(item, refused)])) as T;
}

type Picture = { image_url: string };

/** Every place in `value` with a picture, in their order. */
export function pictures(value: unknown): Picture[] {
  if (Array.isArray(value)) return value.flatMap(pictures);
  if (!value || typeof value !== "object") return [];
  const { type, image_url: url } = value as { type?: unknown; image_url?: unknown };
  return type === "input_image" && typeof url === "string" ? [value as Picture] : Object.values(value).flatMap(pictures);
}

/** The pictures in `input` that a provider's refusal may be about, the likeliest last: the one it points at (`named`),
 * else all, by size if it speaks of one or is a 413, or the newest last. Empty when it's about no picture. */
export function refusedPictures(status: number, refusal: string, input: unknown): { likeliest: Picture[]; named: boolean } {
  if (status !== 413 && !/image(?!_generation)/i.test(refusal)) return { likeliest: [], named: false };
  const at = /input\[(\d+)\]\.(content|output)\[(\d+)\]/.exec(refusal);
  const likeliest = pictures(at ? (input as any)?.[at[1]!]?.[at[2]!]?.[at[3]!] : input);
  if (status === 413 || /large|big|size|exceed|limit|dimension/i.test(refusal)) likeliest.sort((a, b) => a.image_url.length - b.image_url.length);
  return { likeliest, named: !!at };
}
