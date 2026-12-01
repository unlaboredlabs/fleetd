-- The phone app each device runs (hub/app_builds): its build, runtime version and update as it said when it last
-- linked (`app_build_report`), one row per device key, `app` the AppBuild's JSON. people_list shows it on the device.
CREATE TABLE app_builds (
    key_id TEXT PRIMARY KEY,
    app TEXT NOT NULL,
    reported_ms INTEGER NOT NULL
  );
