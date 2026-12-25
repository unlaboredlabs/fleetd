// Small N-API addon that lists what macOS knows of each process, for Stop of "Let bots use this computer"
// (`macOrphans` in fleetd/src/personal_computer/exec.ts): what a command started keeps its launcher's version and the
// app held responsible for it, even once it has left its group, its parent and every open file.
// Compiled in scripts/electronLicences.ts (afterExtract), loaded by the app and by its personal-computer helper.
#include <dlfcn.h>
#include <libproc.h>
#include <node_api.h>
#include <stdint.h>
#include <stdlib.h>

// From Apple's open xnu source (bsd/sys/proc_info.h); the SDK leaves them out.
#define PID_UNIQUE_IDENTIFIER_INFO 17
struct unique_identifier_info {
  uint8_t uuid[16];
  uint64_t id, parent_id;
  int32_t version, original_parent_version;
  uint64_t reserved[2];
};

static void set(napi_env env, napi_value row, const char *name, double value) {
  napi_value number = NULL;
  napi_create_double(env, value, &number);
  napi_set_named_property(env, row, name, number);
}

static napi_value list(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value rows = NULL;
  napi_create_array(env, &rows);
  // Not a public call: without it the list is empty, and Stop says that it can't be sure.
  pid_t (*responsibleFor)(pid_t) = (pid_t(*)(pid_t))dlsym(RTLD_DEFAULT, "responsibility_get_pid_responsible_for_pid");
  int room = proc_listallpids(NULL, 0) + 1024;
  pid_t *pids = responsibleFor == NULL ? NULL : calloc((size_t)room, sizeof(pid_t));
  if (pids == NULL) return rows;
  int count = proc_listallpids(pids, room * (int)sizeof(pid_t));
  uint32_t at = 0;
  for (int i = 0; i < count; i++) {
    struct unique_identifier_info unique = {0};
    struct proc_bsdshortinfo process = {0};
    if (proc_pidinfo(pids[i], PID_UNIQUE_IDENTIFIER_INFO, 0, &unique, sizeof unique) != sizeof unique) continue;
    if (proc_pidinfo(pids[i], PROC_PIDT_SHORTBSDINFO, 0, &process, sizeof process) != sizeof process) continue;
    char path[PROC_PIDPATHINFO_MAXSIZE] = "";
    proc_pidpath(pids[i], path, sizeof path);
    napi_value row = NULL, pathValue = NULL;
    napi_create_object(env, &row);
    set(env, row, "pid", pids[i]);
    set(env, row, "ppid", process.pbsi_ppid);
    set(env, row, "id", (double)unique.id);
    set(env, row, "version", unique.version);
    set(env, row, "startedBy", unique.original_parent_version);
    set(env, row, "app", responsibleFor(pids[i]));
    napi_create_string_utf8(env, path, NAPI_AUTO_LENGTH, &pathValue);
    napi_set_named_property(env, row, "path", pathValue);
    napi_set_element(env, rows, at++, row);
  }
  free(pids);
  return rows;
}

NAPI_MODULE_INIT() {
  napi_value listFunction = NULL;
  napi_create_function(env, "list", NAPI_AUTO_LENGTH, list, NULL, &listFunction);
  napi_set_named_property(env, exports, "list", listFunction);
  return exports;
}
