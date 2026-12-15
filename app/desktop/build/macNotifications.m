#import <UserNotifications/UserNotifications.h>
#include <node_api.h>
#include <stdatomic.h>

static atomic_int status = -1;

static napi_value readStatus(napi_env env, napi_callback_info info) {
  [UNUserNotificationCenter.currentNotificationCenter getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
    atomic_store(&status, (int)settings.authorizationStatus);
  }];
  napi_value result;
  napi_create_int32(env, atomic_load(&status), &result);
  return result;
}

static napi_value request(napi_env env, napi_callback_info info) {
  [UNUserNotificationCenter.currentNotificationCenter requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound
    completionHandler:^(BOOL granted, NSError *error) {
      if (!error) atomic_store(&status, granted ? UNAuthorizationStatusAuthorized : UNAuthorizationStatusDenied);
    }];
  return NULL;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor methods[] = {
    { .utf8name = "status", .method = readStatus },
    { .utf8name = "request", .method = request },
  };
  napi_define_properties(env, exports, 2, methods);
  return exports;
}
