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
// Candidates come from the ledger, not the calendar: every `nightly-*` run
// with `run_started` in the last 7 days and no `run_completed` (one bounded
// SELECT). So a run that stays running or waiting for days and errors later
// is still caught, and a finished run costs no Workflows lookup. For each
// candidate it asks the Workflows API for the instance and, only when it is
// errored or terminated, raises one alert and writes a failed `run_completed`.
//
// Issue #1518: the same-day re-send (`resend-<day>`, nightlyResend.ts) is
// watched the same way, under its own alert source `nightly_resend_failed:<day>`
// so a re-send death is not swallowed by that day's nightly alert. Recording a
// re-send death starts nothing further: runNightlyResend only reads
// `nightly-<day>` rows for its "dead" test.
//
// Order matters: the alert is written first, then the ledger row. The missing
// row is what makes a tick act, so a failed alert write is retried next tick.
// The alert is inserted only if no row for its source exists at all (dismissed
// or not), in one INSERT ... WHERE NOT EXISTS statement so overlapping ticks
// cannot both insert, and a ledger write that keeps failing retries the ledger
// row every hour without stacking a new alert on top of a dismissed one.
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
export const NIGHTLY_RESEND_ALERT_SOURCE_PREFIX = "nightly_resend_failed:";

// Both kinds are ExportWorkflow instances whose id is also their ledger run_id
// (exportWorkflow.ts run(): runId = event.instanceId).
const RUN_KINDS = {
  nightly: { idPrefix: "nightly-", alertPrefix: NIGHTLY_RUN_ALERT_SOURCE_PREFIX },
  resend: { idPrefix: "resend-", alertPrefix: NIGHTLY_RESEND_ALERT_SOURCE_PREFIX },
} as const;
export type WatchedRunKind = keyof typeof RUN_KINDS;

const FAILED_STATES = new Set(["errored", "terminated"]);

const LOOKBACK_MS = 7 * 86_400_000;
// At most one nightly and one re-send per day can be open in the 7-day
// window (14); the cap must not starve the oldest of them (#1518 review).
const MAX_CANDIDATES = 16;

/** The :00 tick of every hour, from the tick's scheduled time (not wall clock). */
export function nightlyWatchDue(scheduledTime: number): boolean {
  return new Date(scheduledTime).getUTCMinutes() < 5;
}

type WatchEnv = Pick<Env, "DB" | "EXPORT_WORKFLOW" | "DCS_BASE_URL">;

export type NightlyWatchResult =
  | { action: "no_instance" }
  | { action: "lookup_failed" }
  | { action: "none"; status: string }
  | { action: "already_recorded"; status: string }
  | { action: "alert_failed"; status: string }
  | { action: "recorded_failure"; status: string; ledgerWritten: boolean };

/** Checks every open nightly run in the ledger; one run's failure never stops the others. */
export async function runNightlyWatch(
  env: WatchEnv,
  scheduledTime: number,
): Promise<Array<NightlyWatchResult & { day: string; runId: string }>> {
  const out: Array<NightlyWatchResult & { day: string; runId: string }> = [];
  if (!nightlyWatchDue(scheduledTime)) return out;
  // occurred_at is epoch ms (the run's event timestamp). run_id
  // 'nightly-YYYY-MM-DD' is the 05:30 cron's id and 'resend-YYYY-MM-DD' the
  // same-day re-send's (#1518); manual runs use other ids.
  const open = await env.DB.prepare(
    `SELECT s.run_id FROM sync_run_log s
      WHERE s.event_type = 'run_started'
        AND (s.run_id LIKE 'nightly-%' OR s.run_id LIKE 'resend-%')
        AND s.occurred_at >= ?1
        AND NOT EXISTS (
          SELECT 1 FROM sync_run_log c WHERE c.run_id = s.run_id AND c.event_type = 'run_completed'
        )
      ORDER BY s.occurred_at DESC
      LIMIT ?2`,
  )
    .bind(scheduledTime - LOOKBACK_MS, MAX_CANDIDATES)
    .all<{ run_id: string }>();
  for (const { run_id } of open.results ?? []) {
    const kind: WatchedRunKind = run_id.startsWith(RUN_KINDS.resend.idPrefix) ? "resend" : "nightly";
    const day = run_id.slice(RUN_KINDS[kind].idPrefix.length);
    try {
      out.push({ day, runId: run_id, ...(await checkNightlyRun(env, day, kind)) });
    } catch (e) {
      // D1 read failed (checkNightlyRun's own lookups and writes are guarded).
      console.error("nightly run watch failed", { runId: run_id, error: e instanceof Error ? e.message : String(e) });
      out.push({ day, runId: run_id, action: "lookup_failed" });
    }
  }
  return out;
}

export async function checkNightlyRun(
  env: WatchEnv,
  day: string,
  kind: WatchedRunKind = "nightly",
): Promise<NightlyWatchResult> {
  const runId = `${RUN_KINDS[kind].idPrefix}${day}`;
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

  const source = `${RUN_KINDS[kind].alertPrefix}${day}`;
  // Worded to be true both when the run stopped part way and when it finished
  // but could not record its finish (exportWorkflow.ts throws in that case too).
  const what =
    kind === "resend"
      ? `the same-day re-send to Door43 for ${day} (export only, started because that night's run died)`
      : `the nightly Door43 sync and export for ${day}`;
  const checkWhat = kind === "resend" ? "which books were exported" : "which books were synced and exported";
  const message =
    `Benjamin — ${what} stopped early or could not record its finish ` +
    `(Workflow ${status}${errorText ? `: ${errorText.slice(0, 160)}` : ""}). ` +
    `Edits are safe in the editor; check ${checkWhat} with ` +
    `\`wrangler workflows instances describe bible-editor-export ${runId} --env production\`.`;
  try {
    await env.DB.prepare(
      `INSERT INTO system_alerts (username, severity, source, message, link_url)
       SELECT ?1, 'error', ?2, ?3, ?4
        WHERE NOT EXISTS (SELECT 1 FROM system_alerts WHERE username = ?1 AND source = ?2)`,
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
