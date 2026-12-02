// Issue #1500: detect a nightly export run that died without recording it.
//
// On 2026-12-01 the nightly Workflow hit Cloudflare's per-invocation request
// cap ("Too many API requests by single Worker invocation"). Once a run is
// over the cap every later D1 call in that same run fails, including its own
// failure alerts and its `ledger-run-completed` step, so `sync_run_log` held
// only `run_started` and the app showed nothing. The run cannot report its own
// death; a later invocation with a fresh budget has to.
//
// This runs from the */5 poll cron (index.ts) on the :00 tick of every hour.
// Each tick checks yesterday's run and, from 06:00 UTC (after the 05:30 cron
// creates it), today's: a run still going at 23:00 that dies later, or one
// that dies after midnight, is caught on the next day's ticks. For each day it
// asks the Workflows API for the deterministic instance (`nightly-<day>`) and,
// only when that instance is errored or terminated AND the ledger has
// `run_started` without `run_completed`, raises one alert and writes a failed
// `run_completed`.
//
// Order matters: the alert is written first, then the ledger row. The missing
// row is what makes a tick act, so a failed alert write is retried next tick.
// The alert is inserted only if no row for its source exists at all (dismissed
// or not), so a ledger write that keeps failing retries the ledger row every
// hour without stacking a new alert on top of a dismissed one.
//
// Unverified: that `status()` reports `errored` for a cap-killed instance in
// production. Locally (wrangler dev) it does for a run that threw. The exact
// error `get()` throws for a missing instance in production is also unverified;
// anything not matching /not.?found/ is logged as an error.
import type { Env } from "./index";
import { appendSyncRunEvent, syncRunEventKey } from "./syncRunLog";

// Same account the export workflow's own alerts go to (exportWorkflow.ts
// EXPORT_ALERT_USERNAME). Not imported: that module pulls in
// `cloudflare:workers`, which this small module and its test stay clear of.
const ALERT_USERNAME = "deferredreward";
export const NIGHTLY_RUN_ALERT_SOURCE_PREFIX = "nightly_run_failed:";

const FAILED_STATES = new Set(["errored", "terminated"]);

/**
 * The nightly runs (UTC days) a tick should check, from the tick's scheduled
 * time (not wall clock): none off the :00 tick; yesterday's always; today's
 * from 06:00 UTC, after the 05:30 cron has created it.
 */
export function nightlyWatchDays(scheduledTime: number): string[] {
  const d = new Date(scheduledTime);
  if (d.getUTCMinutes() >= 5) return [];
  const today = d.toISOString().slice(0, 10);
  const yesterday = new Date(scheduledTime - 86_400_000).toISOString().slice(0, 10);
  return d.getUTCHours() >= 6 ? [today, yesterday] : [yesterday];
}

type WatchEnv = Pick<Env, "DB" | "EXPORT_WORKFLOW" | "DCS_BASE_URL">;

export type NightlyWatchResult =
  | { action: "no_instance" }
  | { action: "lookup_failed" }
  | { action: "none"; status: string }
  | { action: "already_recorded"; status: string }
  | { action: "alert_failed"; status: string }
  | { action: "recorded_failure"; status: string; ledgerWritten: boolean };

/** Checks every day `nightlyWatchDays` names; one day's failure never stops the other. */
export async function runNightlyWatch(
  env: WatchEnv,
  scheduledTime: number,
): Promise<Array<NightlyWatchResult & { day: string }>> {
  const out: Array<NightlyWatchResult & { day: string }> = [];
  for (const day of nightlyWatchDays(scheduledTime)) {
    try {
      out.push({ day, ...(await checkNightlyRun(env, day)) });
    } catch (e) {
      // D1 read failed (checkNightlyRun's own lookups and writes are guarded).
      console.error("nightly run watch failed", { day, error: e instanceof Error ? e.message : String(e) });
      out.push({ day, action: "lookup_failed" });
    }
  }
  return out;
}

export async function checkNightlyRun(env: WatchEnv, day: string): Promise<NightlyWatchResult> {
  const runId = `nightly-${day}`;
  let status: string;
  let errorText: string | null = null;
  try {
    const instance = await env.EXPORT_WORKFLOW.get(runId);
    const s = await instance.status();
    status = s.status;
    if (s.error) errorText = `${s.error.name}: ${s.error.message}`;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // No instance for that day (the cron did not fire, or it is no longer
    // retained) is a normal answer. Anything else is a Workflows API problem
    // worth seeing in `wrangler tail`; either way there is nothing to judge.
    if (/not.?found/i.test(msg)) return { action: "no_instance" };
    console.error("nightly run watch: instance lookup failed", { runId, error: msg });
    return { action: "lookup_failed" };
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
  // Worded to be true both when the run stopped part way and when it finished
  // but could not record its finish (exportWorkflow.ts throws in that case too).
  const message =
    `Benjamin — the nightly Door43 sync and export for ${day} stopped early or could not record its finish ` +
    `(Workflow ${status}${errorText ? `: ${errorText.slice(0, 160)}` : ""}). ` +
    `Edits are safe in the editor; check which books were synced and exported with ` +
    `\`wrangler workflows instances describe bible-editor-export ${runId} --env production\`.`;
  try {
    const existing = await env.DB.prepare(
      `SELECT 1 AS one FROM system_alerts WHERE username = ?1 AND source = ?2 LIMIT 1`,
    )
      .bind(ALERT_USERNAME, source)
      .first<{ one: number }>();
    if (!existing) {
      await env.DB.prepare(
        `INSERT INTO system_alerts (username, severity, source, message, link_url)
         VALUES (?1, 'error', ?2, ?3, ?4)`,
      )
        .bind(ALERT_USERNAME, source, message, `${env.DCS_BASE_URL}/unfoldingWord`)
        .run();
    }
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
