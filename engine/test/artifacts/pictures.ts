// Pictures for the tests of a chat's pictures and their previews.

/** A screenshot-like PNG, 2400×1600 unless asked: bands of colour and noise, so it doesn't compress to nothing. */
export async function screenshot(w = 2400, h = 1600): Promise<Uint8Array> {
  const rgb = new Uint8Array(w * h * 3);
  let seed = 7;
  for (let i = 0; i < rgb.length; i += 3) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const y = Math.floor(i / 3 / w);
    rgb[i] = (y * 7) & 255;
    rgb[i + 1] = seed & 15;
    rgb[i + 2] = (y >> 3) & 255;
  }
  const bmp = bitmap(w, h, rgb);
  return await new Bun.Image(bmp).png().bytes();
}

/** A 24-bit BMP of `rgb`, top row first: something Bun.Image reads, to make a PNG of. */
function bitmap(w: number, h: number, rgb: Uint8Array): Uint8Array {
  const row = Math.ceil((w * 3) / 4) * 4;
  const out = new Uint8Array(54 + row * h);
  const v = new DataView(out.buffer);
  out.set([0x42, 0x4d]);
  v.setUint32(2, out.length, true);
  v.setUint32(10, 54, true);
  v.setUint32(14, 40, true);
  v.setInt32(18, w, true);
  v.setInt32(22, -h, true);
  v.setUint16(26, 1, true);
  v.setUint16(28, 24, true);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const from = (y * w + x) * 3;
      const to = 54 + y * row + x * 3;
      out[to] = rgb[from + 2] as number;
      out[to + 1] = rgb[from + 1] as number;
      out[to + 2] = rgb[from] as number;
    }
  }
  return out;
}
