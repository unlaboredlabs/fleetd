// Offline shader for the Duo. Coordinates are in the wide film's Retina pixels, centered on
// the hinge. W is one leaf's width, H half its height, R the corner radius, D the thickness,
// P camera distance, B screen inset. See render.py for the viewports and light on the floor.
#include <algorithm>
#include <cmath>
using namespace std;
using byte_t = unsigned char;
struct RGB {
  float r, g, b;
  RGB(float x = 0) : r(x), g(x), b(x) {}
  RGB(float x, float y, float z) : r(x), g(y), b(z) {}
  RGB operator+(RGB q) const { return {r + q.r, g + q.g, b + q.b}; }
  RGB operator*(float t) const { return {r * t, g * t, b * t}; }
};
float sat(float v) { return clamp(v, 0.f, 1.f); }
float sm(float a, float b, float v) {
  float t = sat((v - a) / (b - a));
  return t * t * (3 - 2 * t);
}
float sq(float v) { return v * v; }
float glow(float x) { return abs(x) > 3.4f ? 0 : expf(-x * x); }
RGB mix(RGB a, RGB b, float k) { return a * (1 - k) + b * k; }
struct Image {
  byte_t *buf;
  int w, h;
  RGB tex(int x, int y) {
    auto p = buf + (y * w + x) * 3;
    return RGB(p[0], p[1], p[2]);
  }
  RGB sample(float u, float v) {
    float x = clamp(w * u - .5f, 0.f, w - 1.001f), y = clamp(h * v - .5f, 0.f, h - 1.001f);
    int i = x, j = y;
    return mix(mix(tex(i, j), tex(i + 1, j), x - i), mix(tex(i, j + 1), tex(i + 1, j + 1), x - i), y - j);
  }
};
const float W = 404, H = 289, R = 56, D = 26, P = 3520, B = 16;
const RGB metal(1.025, 1.008, .972), glass(7, 8, 10);
// A book hinge, in millimetre-proportional units. Project from the eye to each physical surface.
struct Scene {
  Image inner, cover;
  float a, c, s, wake, shine;
  float edge(float x, float y, bool outer) {
    float u = x - W + R, v = abs(y) - H + R;
    if (outer && x < 10)
      return 10 - hypotf(max(0.f, 10 - x), max(0.f, abs(y) - H + 10));
    return R - (min(max(u, v), 0.f) + hypotf(max(u, 0.f), max(v, 0.f)));
  }
  RGB titanium(float x, float y, float d, bool fixed, bool outer) {
    // Rolled chamfer: local normal, studio key and a long black flag in the rim, not a constant stroke.
    float vx = max(0.f, x - W + R), vy = max(0.f, abs(y) - H + R);
    float n = hypotf(vx, vy) + .01f;
    float key = (-y > 0 ? vy : -vy) / n * .69f + ((!fixed && !outer) ? vx : -vx) / n * .42f;
    float L = 159 + key * 41 + 31 * glow((x - 330) / 70) + 16 * glow((y + 165) / 65) - 29 * glow((x - 94) / 65);
    if (!fixed)
      L += shine * 34 - 31 * s * s;
    L = L * (.5f + .5f * sm(0, 1.1, d)) + 48 * glow((d - 1.5f) / .65f) - 69 * glow((d - 4.1f) / .85f) +
        43 * glow((d - 4.95f) / .48f);
    if (x < 19 && !outer && abs(y) > H - 6) {
      L += 22 * glow((x - 7) / 5) - 46 * glow((x - 17) / 1.3f) - 18 * glow(x / 4);
    }
    if (fixed && (abs(x - 85) < 1.9f || (abs(y - 187) < 1.8f && x > W - 7)))
      L *= .75f;
    return metal * L;
  }
  RGB face(float x, float y, float d, bool fixed, bool outer) {
    if (d < 5.4f)
      return titanium(x, y, d, fixed, outer);
    float ref = glow((x - 300 + (.42f * y) + 700 * (outer ? (1 - c) : (1 + c))) / 98);
    RGB black = glass + RGB(.91, 1, 1.07) * (2 + ref * 6 + 5 * glow((d - 6.3f) / .6f) + (!fixed ? shine * 8 : 0));
    float bezel = outer ? 14.0f : B;
    if (d < bezel || (outer && x < 14.5f))
      return black;
    if (outer) {
      float r = hypotf(x - (W - 51), y + H - 50);
      if (r < 14.1) {
        float l = glow((r - 5) / .9f) * 15 + glow((r - 3) / 2) * 10 + glow((r - 13) / .8) * 6 +
                  glow(hypotf(x - (W - 49), y + H - 48) / 1.4) * 43;
        return RGB(2, 3, 5) + RGB(.67, .83, 1) * l;
      }
      RGB pix = cover.sample((x - 14.5f) / (W - 28.5f), (y + H - 14) / (2 * (H - 14)));
      float k = (1 - .31f * powf(s, 4)) * (1 - .92f * sm(50, 90, a));
      return mix(black, pix, k) + RGB(.96f, .99f, 1.f) * (ref * shine * 27);
    }
    // One continuous light-emitting panel. Its brightness rises across both halves, in their own coordinates.
    float px = fixed ? x : -x;
    RGB pix = inner.sample(.5f + px / (2 * (W - B)), .5f + y / (2 * (H - B)));
    float crease = (.009f + .066f * s * s) * (glow((px + 3) / 6) + .25f * glow((px - 11) / 6));
    float reflect = fixed ? 0 : shine * ref * 19;
    float k = wake * (1 - crease) * (fixed ? (1 - .23f * glow(x / (4 + 66 * s)) * s) : 1 - .46f * powf(s, 3));
    return mix(black, pix, k) + RGB(.94f, .99f, 1) * (reflect + glow((px - 5) / 4) * s * 5);
  }
  RGB side(float w, float y, float u) {
    float bend = (u - W + R) / R, flag = glow((y - 77) / 96), sky = glow((y + 215) / 77);
    float L = 132 + 31 * sky - 39 * flag + 22 * shine + 48 * glow((w - 3) / 1.5) - 55 * glow((w - 1) / .7) +
              33 * glow((w - D + 2) / 1.1) - 37 * glow((w - D + .5) / .9);
    if (bend < .999f)
      L += (-y > 0 ? 1 : -1) * 60 * (1 - bend) + 36 * glow((bend - .75) / .17);
    if (abs(y + 158) < 1.8f || abs(y - 188) < 1.8f)
      L *= .66f;
    return metal * L;
  }
  RGB ray(float x, float y) {
    RGB col(-1);
    // Spine shows only as long as it has not wrapped under the turning shell.
    float spine = 10.4f * sm(125, 12, a);
    if (x >= -spine && x < 3 && abs(y) < H - 1) {
      float u = (x + spine) / (spine + 3);
      if (abs(y) < H - 7 || sq((abs(y) - H + 7) / 6) + sq(min(0.f, 2 * u - 1)) < 1)
        col = metal * (68 + 105 * glow((u - .39) / .29) + 27 * glow((u - .17) / .08) - 31 * glow((u - .81) / .14) -
                       32 * glow((abs(y) - 258) / 2));
    }
    if ((y >= -H - 2.7 && y < -H + 1 && (abs(x - 144) < 23 || abs(x - 205) < 23)) ||
        (x > W - 1 && x < W + 2.7 && abs(y + 79) < 44))
      col = metal * (104 + 60 * glow((y + H + 1.6f) / .8) + 48 * glow((x - W - 2) / .8));
    if (x >= 0) {
      float d = edge(x, y, false);
      if (d >= 0)
        col = face(x, y, d, true, false);
    }
    // Back-project to the two planes w=0 and w=D in leaf space (u,v,w). The free edge is the intervening swept arc.
    // Anamorphic compensation around the hinge axis: keep the outer silhouette inside its final stop
    // as the leading bevel comes toward the viewer. Keep the vertical perspective of the free edge.
    x /= 1 - s * (W / P + sm(.45f, -.5f, c) * D / W);
    float den = c + s * x / P;
    bool out = c * P > D;
    if (abs(den) > .000001f) {
      float u = (x + (out ? D : 0) * (s - c * x / P)) / den;
      if (u >= 0 && u <= W) {
        float v = y * (1 - (s * u + (out ? D : 0) * c) / P);
        float d = edge(u, v, out);
        if (d >= 0 && (!out || abs(v) < H))
          return face(u, v, d, false, out);
      }
    }
    if (s < .0001f)
      return col;
    // Front-most intersection of the ray with the end of the chassis, including the quadrant at either end.
    float q = s - c * x / P;
    if (q <= 0)
      return col;
    float w = (W * den - x) / q, v = y * (1 - (W * s + c * w) / P), u = W;
    if (abs(v) > H - R) {
      float k = (abs(y) / P) / q, h = abs(v) - H + R;
      if (h > R || k < 0 || k > 10)
        return col;
      // (u-W+R)^2+(h+(W-u)k)^2=R^2
      float m = h + k * R;
      float disc = (1 + k * k) * R * R - m * m;
      if (disc < 0)
        return col;
      float delta = (m * k + sqrtf(disc)) / (1 + k * k);
      u = W - R + delta;
      w = (u * den - x) / q;
      v = y * (1 - (u * s + c * w) / P);
    }
    if (w >= 0 && w <= D && abs(v) < H)
      return side(w, v, u);
    return col;
  }
};
extern "C" void phone(byte_t *target, byte_t *inner, byte_t *outer, float angle, int samples, int width, int height,
                      float zoom, int offY) {
  Scene f;
  f.inner = {inner, 1376, 968};
  f.cover = {outer, 672, 978};
  f.a = angle;
  f.s = sinf(angle * M_PI / 180);
  f.c = cosf(angle * M_PI / 180);
  if (angle >= 180)
    f.s = 0;
  f.wake = sm(31, 119, angle);
  f.shine = glow((angle - 40) / 16) + glow((angle - 140) / 21);
#pragma omp parallel for num_threads(2)
  for (int iy = 0; iy < height; iy++)
    for (int ix = 0; ix < width; ix++) {
      auto p = target + 4 * (width * iy + ix);
      int count = 0;
      RGB sum;
      if (abs(iy - height / 2 - offY) < 334 * zoom && abs(ix - width / 2) < 421 * zoom)
        for (int j = 0; j < samples; j++)
          for (int i = 0; i < samples; i++) {
            RGB r = f.ray((ix - width / 2 + (i + .5f) / samples) / zoom,
                          (iy - height / 2 - offY + (j + .5f) / samples) / zoom);
            if (r.r >= 0) {
              sum = sum + r;
              count++;
            }
          }
      if (count) {
        auto r = sum * (1.f / count);
        p[0] = min(255.f, r.r + .5f);
        p[1] = min(255.f, r.g + .5f);
        p[2] = min(255.f, r.b + .5f);
      }
      p[3] = roundf(count * 255.f / (samples * samples));
    }
}
