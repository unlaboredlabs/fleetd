// @vitest-environment happy-dom
// A WebM card's poster (poster.ts): drawn once a seek into the first piece lands, never at `loadeddata`, where Chrome
// has no frame to draw yet and every card came out black.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { firstWebmPicture, WEBM_POSTER_AT } from "./poster";

/** A <video> whose events fire when the test says, and what the poster did with it. */
class FakeVideo extends EventTarget {
  muted = false;
  preload = "";
  videoWidth = 1280;
  videoHeight = 800;
  seeks: number[] = [];
  end = 55.7;
  get buffered() {
    return { length: 1, start: () => 0, end: () => this.end };
  }
  set currentTime(t: number) {
    this.seeks.push(t);
  }
  set src(_: string) {
    // Loading starts; the test fires loadeddata.
  }
  removeAttribute() {}
  load() {}
}

let video: FakeVideo;
let drawn: number[];

beforeEach(() => {
  video = new FakeVideo();
  drawn = [];
  const make = (name: string) => document.createElementNS("http://www.w3.org/1999/xhtml", name);
  vi.spyOn(document, "createElement").mockImplementation(((name: string) => {
    if (name === "video") return video;
    if (name === "canvas")
      return { width: 0, height: 0, getContext: () => ({ drawImage: () => drawn.push(video.seeks.length) }), toDataURL: () => "data:image/jpeg;base64,AAAA" };
    return make(name);
  }) as never);
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:poster");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());

const tick = () => new Promise((r) => setTimeout(r, 0));

it("draws half a second in, once its seek lands, not at loadeddata", async () => {
  const poster = firstWebmPicture(new Uint8Array(8));
  await tick();
  video.dispatchEvent(new Event("loadeddata"));
  await tick();
  expect(video.seeks).toEqual([WEBM_POSTER_AT]);
  expect(drawn).toEqual([]);
  video.dispatchEvent(new Event("seeked"));
  await expect(poster).resolves.toBe("data:image/jpeg;base64,AAAA");
  expect(drawn).toEqual([1]);
});

it("takes a recording shorter than that halfway through what came", async () => {
  video.end = 0.4;
  const poster = firstWebmPicture(new Uint8Array(8));
  await tick();
  video.dispatchEvent(new Event("loadeddata"));
  await tick();
  expect(video.seeks).toEqual([0.2]);
  video.dispatchEvent(new Event("seeked"));
  await expect(poster).resolves.toBe("data:image/jpeg;base64,AAAA");
});

it("goes without one when the seek fails", async () => {
  const poster = firstWebmPicture(new Uint8Array(8));
  await tick();
  video.dispatchEvent(new Event("loadeddata"));
  await tick();
  video.dispatchEvent(new Event("error"));
  await expect(poster).resolves.toBeUndefined();
  expect(drawn).toEqual([]);
});
