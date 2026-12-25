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
    });
    expect(status).toEqual({ supported: true, accessibility: true, screenRecording: false });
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
      addon,
      openExternal: (url) => {
        opened.push(url);
      },
    });
    await requestMacPersonalPermission("screen_recording", {
      platform: "darwin",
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
      addon: {
        status: () => ({ accessibility: true, screenRecording: true }),
        requestAccessibility: () => true,
        requestScreenRecording: () => true,
      },
      openExternal: (url) => {
        opened.push(url);
      },
    });
    expect(res).toEqual({ supported: true, accessibility: true, screenRecording: true });
    expect(opened).toEqual([]);
  });
});
