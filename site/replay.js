// Replays of a visit, loaded by visit.js only after a yes. PostHog's own recorder (posthog-js, pinned in
// docs/site/package.json and served from here, build.mjs), with everything else it does switched off: it sends replays
// and nothing more. What the page says is masked here, in the browser: every text and input becomes asterisks, every
// picture a blank box, and an attribute's value goes only when it is layout (KEPT). It stores nothing itself: visit.js
// keeps the visitor's id and session. Whether it records at all, and how many visits, is set in PostHog's project.
import posthog from "/posthog/module.js";
import "/posthog/recorder.js";

/** The attributes a replay needs to look like the page: none holds words, an address or what someone typed. */
const KEPT = /^(rr_.*|_cssText|class|id|style|dir|lang|type|rel|media|hidden|open|disabled|colspan|rowspan|width|height|data-theme)$/;
/** What a replay's event is made of; nothing else of PostHog's goes. */
const FIELDS = ["token", "distinct_id", "$session_id", "$window_id", "$snapshot_data", "$snapshot_bytes", "$lib", "$lib_version"];

/** Starts replays for `visitor`; returns how to stop them, and the session they are in. */
export function start({ key, visitor, address, properties }) {
  let on = true;
  posthog.init(key, {
    api_host: `${location.origin}/visit`,
    ui_host: "https://eu.posthog.com",
    bootstrap: { distinctID: visitor.id, sessionID: visitor.session },
    persistence: "memory",
    person_profiles: "never",
    autocapture: false,
    rageclick: false,
    capture_pageview: false,
    capture_pageleave: false,
    capture_performance: false,
    capture_heatmaps: false,
    capture_dead_clicks: false,
    capture_exceptions: false,
    disable_surveys: true,
    disable_product_tours: true,
    disable_conversations: true,
    disable_web_experiments: true,
    advanced_disable_feature_flags: true,
    disable_external_dependency_loading: true,
    enable_recording_console_log: false,
    save_referrer: false,
    save_campaign_params: false,
    before_send: (event) =>
      on && event?.event === "$snapshot"
        ? { ...event, $set: undefined, $set_once: undefined, properties: { ...Object.fromEntries(FIELDS.filter((name) => name in event.properties).map((name) => [name, event.properties[name]])), ...properties } }
        : null,
    session_recording: {
      maskAllInputs: true,
      maskTextSelector: "*",
      blockSelector: "img,picture,video,audio,canvas,svg,iframe,object,embed",
      maskAttributeFn: (name, value) => (KEPT.test(name) ? value : "*"),
      recordHeaders: false,
      recordBody: false,
      recordCrossOriginIframes: false,
      captureCanvas: { recordCanvas: false },
      // The page's address in the replay: the canonical one.
      maskCapturedNetworkRequestFn: (request) => ({ ...request, name: address }),
    },
  });
  return {
    session: () => posthog.get_session_id(),
    stop() {
      on = false;
      posthog.stopSessionRecording();
    },
  };
}
