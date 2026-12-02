// Issue #1500: detect a nightly export run that died without recording it.
//
// On 2026-12-01 the nightly Workflow hit Cloudflare's per-invocation request
// cap ("Too many API requests by single Worker invocation"). Once a run is
// over the cap every later D1 call in that same run fails, including its own
// failure alerts and its `ledger-run-completed` step, so `sync_run_log` held
// only `run_started` and the app showed nothing. The run cannot report its own
// death; a later invocation with a fresh budget has to.
//
// This runs from the */5 poll cron (index.ts), hourly from 06:00 UTC on the
// day of the run. It asks the Workflows API for the day's deterministic
// instance (`nightly-<day>`, created by the 05:30 cron) and, only when that
// instance is errored or terminated AND the ledger has `run_started` without
// `run_completed`, raises one alert and writes a failed `run_completed`.
//
// Order matters: the alert is written first, then the ledger row. The missing
// row is what makes a tick act, so if the alert write fails the next tick
// tries again; if the row write fails after the alert, the next tick replaces
// the undismissed alert rather than stacking a second one.
//
// Unverified: that `status()` reports `errored` for a cap-killed instance. The
// 2026-12-01 instance showed as Errored in `wrangler workflows instances
// describe`, which reads the same API, but this code has not seen one live.
import type { Env } from "./index";
import { appendSyncRunEvent, syncRunEventKey } from "./syncRunLog";

// Same account the export workflow's own alerts go to (exportWorkflow.ts
// EXPORT_ALERT_USERNAME). Not imported: that module pulls in
// `cloudflare:workers`, which this small module and its test stay clear of.
const ALERT_USERNAME = "deferredreward";
export const NIGHTLY_RUN_ALERT_SOURCE_PREFIX = "nightly_run_failed:";

const FAILED_STATES = new Set(["errored", "terminated"]);

/** Hourly from 06:00 through 23:00 UTC, on the tick's scheduled time (not wall clock). */
export function nightlyWatchDue(scheduledTime: number): boolean {
  const d = new Date(scheduledTime);
  return d.getUTCMinutes() < 5 && d.getUTCHours() >= 6;
}

export type NightlyWatchResult =
  | { action: "no_instance" }
  | { action: "none"; status: string }
  | { action: "already_recorded"; status: string }
  | { action: "alert_failed"; status: string }
  | { action: "recorded_failure"; status: string; ledgerWritten: boolean };

export async function checkNightlyRun(
  env: Pick<Env, "DB" | "EXPORT_WORKFLOW" | "DCS_BASE_URL">,
  day: string,
): Promise<NightlyWatchResult> {
  const runId = `nightly-${day}`;
  let status: string;
  let errorText: string | null = null;
  try {
    const instance = await env.EXPORT_WORKFLOW.get(runId);
    const s = await instance.status();
    status = s.status;
    if (s.error) errorText = `${s.error.name}: ${s.error.message}`;
  } catch {
    // No instance for that day (the cron did not fire, or the id is retained
    // no longer). Nothing to judge.
    return { action: "no_instance" };
  }
  if (!FAILED_STATES.has(status)) return { action: "none", status };

  const rows = await env.DB.prepare(
    `SELECT event_type FROM sync_run_log
      WHERE run_id = ?1 AND event_type IN ('run_started', 'run_completed')`,
  )
    .bind(runId)
    .all<{ event_type: string }>();
  const types = new Set((rows.results ?? []).map((r) => r.event_type));
  if (types.has("run_completed")) return { action: "already_recorded", status };
  if (!types.has("run_started")) return { action: "none", status };

  const source = `${NIGHTLY_RUN_ALERT_SOURCE_PREFIX}${day}`;
  const message =
    `Benjamin — the nightly Door43 sync and export for ${day} stopped early (Workflow ${status}` +
    `${errorText ? `: ${errorText.slice(0, 160)}` : ""}). ` +
    `Books after the stop were not synced and may not have been exported; edits are safe in the editor. ` +
    `Check \`wrangler workflows instances describe bible-editor-export ${runId} --env production\`.`;
  try {
    // Same replace-undismissed shape as recordPrFailureAlert: consecutive ticks
    // never stack. A dismissed alert is left alone, because once the ledger row
    // below exists no later tick reaches this point.
    await env.DB.prepare(
      `DELETE FROM system_alerts WHERE username = ?1 AND source = ?2 AND dismissed_at IS NULL`,
    )
      .bind(ALERT_USERNAME, source)
      .run();
    await env.DB.prepare(
      `INSERT INTO system_alerts (username, severity, source, message, link_url)
       VALUES (?1, 'error', ?2, ?3, ?4)`,
    )
      .bind(ALERT_USERNAME, source, message, `${env.DCS_BASE_URL}/unfoldingWord`)
      .run();
  } catch (e) {
    console.error("nightly run watch: alert write failed", { runId, error: e instanceof Error ? e.message : String(e) });
    return { action: "alert_failed", status };
  }

  // INSERT OR IGNORE on the unique event_key: if the run itself manages to
  // write its run_completed later, or already raced us, only one row stays.
  const ledgerWritten = await appendSyncRunEvent(env as Env, {
    runId,
    eventKey: syncRunEventKey(runId, "run_completed"),
    eventType: "run_completed",
    occurredAt: Date.now(),
    status: "failed",
    details: {
      error: (errorText ?? `instance ${status}`).slice(0, 180),
      instanceStatus: status,
      recordedBy: "nightly-run-watch",
    },
  });
  return { action: "recorded_failure", status, ledgerWritten };
}
