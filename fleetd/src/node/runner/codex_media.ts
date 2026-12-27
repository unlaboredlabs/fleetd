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
 * end the session for good. The words depend on its data alone, so the cached part of the prompt stays the same. */
export function withoutBrokenMedia<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withoutBrokenMedia) as T;
  if (!value || typeof value !== "object") return value;
  const { type, image_url: image, audio_url: audio } = value as { type?: unknown; image_url?: unknown; audio_url?: unknown };
  const picture = type === "input_image";
  const url = picture ? image : type === "input_audio" ? audio : undefined;
  if (typeof url === "string") {
    const why = problem(url, picture);
    const text = `[A ${picture ? "picture" : "sound"} was left out here because ${why}. You have not ${picture ? "seen" : "heard"} it.]`;
    return why ? { type: "input_text", text } as T : value;
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutBrokenMedia(item)])) as T;
}
