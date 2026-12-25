import { describe, expect, test } from "vitest";
import {
  MAC_PERSONAL_PANE_URLS,
  readMacPersonalPermissions,
  requestMacPersonalPermission,
} from "./macPersonalTcc";

describe("macPersonalTcc", () => {
  test("returns unsupported on non-macOS platforms without opening anything", async () => {
    const opened: string[] = [];
    expect(readMacPersonalPermissions({ platform: "linux", addon: null })).toEqual({
      supported: false,
      accessibility: false,
      screenRecording: false,
    });
    const res = await requestMacPersonalPermission("accessibility", {
      platform: "linux",
      addon: null,
      openExternal: (url) => {
        opened.push(url);
      },
    });
    expect(res.supported).toBe(false);
    expect(opened).toEqual([]);
  });

  test("reads native TCC status on macOS", () => {
    const status = readMacPersonalPermissions({
      platform: "darwin",
      addon: {
        status: () => ({ accessibility: true, screenRecording: false }),
        requestAccessibility: () => true,
        requestScreenRecording: () => false,
      },
      systemVersion: "27.0.1",
    });
    expect(status).toEqual({ supported: true, accessibility: true, screenRecording: false, macOS: 27 });
  });

  test("requests native permission and opens System Settings pane when still denied", async () => {
    const calls: string[] = [];
    const opened: string[] = [];
    const addon = {
      status: () => ({ accessibility: false, screenRecording: false }),
      requestAccessibility: () => {
        calls.push("ax");
        return false;
      },
      requestScreenRecording: () => {
        calls.push("sr");
        return false;
      },
    };
    await requestMacPersonalPermission("accessibility", {
      platform: "darwin",
      systemVersion: "26.1",
      addon,
      openExternal: (url) => {
        opened.push(url);
      },
    });
    await requestMacPersonalPermission("screen_recording", {
      platform: "darwin",
      systemVersion: "26.1",
      addon,
      openExternal: (url) => {
        opened.push(url);
      },
    });
    expect(calls).toEqual(["ax", "sr"]);
    expect(opened).toEqual([
      MAC_PERSONAL_PANE_URLS.accessibility,
      MAC_PERSONAL_PANE_URLS.screen_recording,
    ]);
  });

  test("skips opening System Settings if permission is already granted", async () => {
    const opened: string[] = [];
    const res = await requestMacPersonalPermission("accessibility", {
      platform: "darwin",
      systemVersion: "26.1",
      addon: {
        status: () => ({ accessibility: true, screenRecording: true }),
        requestAccessibility: () => true,
        requestScreenRecording: () => true,
      },
      openExternal: (url) => {
        opened.push(url);
      },
    });
    expect(res).toEqual({ supported: true, accessibility: true, screenRecording: true, macOS: 26 });
    expect(opened).toEqual([]);
  });
});
