// Tiny universal N-API addon loaded in the Electron main process on macOS so Accessibility and Screen Recording
// permission checks and OS prompts run under fleetd.app's own bundle identity (sh.fleetd.app).
// Compiled in scripts/electronLicences.ts (afterExtract) alongside macNotifications.node.
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#include <node_api.h>

static napi_value readStatus(napi_env env, napi_callback_info info) {
  (void)info;
  BOOL accessibility = AXIsProcessTrusted();
  BOOL screenRecording = CGPreflightScreenCaptureAccess();

  napi_value obj = NULL;
  napi_create_object(env, &obj);

  napi_value axVal = NULL;
  napi_get_boolean(env, accessibility ? true : false, &axVal);
  napi_set_named_property(env, obj, "accessibility", axVal);

  napi_value srVal = NULL;
  napi_get_boolean(env, screenRecording ? true : false, &srVal);
  napi_set_named_property(env, obj, "screenRecording", srVal);

  return obj;
}

static napi_value requestAccessibility(napi_env env, napi_callback_info info) {
  (void)info;
  NSDictionary *options = @{ (__bridge id)kAXTrustedCheckOptionPrompt : @YES };
  BOOL trusted = AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options);

  napi_value result = NULL;
  napi_get_boolean(env, trusted ? true : false, &result);
  return result;
}

static napi_value requestScreenRecording(napi_env env, napi_callback_info info) {
  (void)info;
  BOOL granted = CGRequestScreenCaptureAccess();

  napi_value result = NULL;
  napi_get_boolean(env, granted ? true : false, &result);
  return result;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor methods[] = {
    { .utf8name = "status", .method = readStatus },
    { .utf8name = "requestAccessibility", .method = requestAccessibility },
    { .utf8name = "requestScreenRecording", .method = requestScreenRecording },
  };
  napi_define_properties(env, exports, 3, methods);
  return exports;
}
