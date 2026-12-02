// Issue #1503 (Benjamin's option B): when a nightly run dies part way, send
// the books that are ready to Door43 later the same day instead of waiting a
// night.
//
// Runs on the hourly :00 ticks of the existing */5 poll cron (index.ts) from
// 10:00 through 20:00 UTC, right after the dead-run detector
// (nightlyRunWatch.ts) in the same tick. Never at 09:xx: the only fixed-time
// Door43 job is the 09:00 UTC merge sweep (`merge-be-prs.yaml` in the en_*
// repos; see the issue's re-triage comment). Several hours rather than one
// slot, so a failed create, a missed tick, or a death the detector records
// after 10:00 (the run was still `running` then) still gets a re-send that
// day.
//
// It starts a re-send only when the run whose id is exactly
// `nightly-<this tick's UTC day>` is recorded dead in sync_run_log:
//   - a `run_completed` row with status `failed`, written by the detector for
//     a run that died without recording it, or by the run's own catch in
//     ExportWorkflow.run() when it threw; or
//   - a `run_completed` row carrying `exportSkipped` in its details (#1500):
//     the locked-books step failed, so the run exported nothing and recorded
//     `completed_with_failures`. A `completed_with_failures` without that
//     marker (some books failed, the rest exported) does not count.
// Matching the exact id keeps a death recorded on a later day (a run that
// hung and errored the next day) from starting a re-send then.
//
// The re-send is an ExportWorkflow instance with `exportOnly` (no Door43→D1
// sync; every export gate kept, see ExportParams.exportOnly) and the fixed id
// `resend-<day>`. It starts at most once a day: a `run_started` row for that
// id means it already started, so no create is attempted; and a create for
// the same id fails on the duplicate as a second guard. A re-send that itself
// dies is recorded by the detector under its own alert source (#1518), and
// its failed `run_completed` sits under `resend-<day>`, which the "dead" test
// below never reads, so it starts nothing further.
//
// Unverified: the exact error text Workflows throws on a duplicate id in
// production (matched loosely below), and that the new instance gets a fresh
// subrequest budget.
import type { Env } from "./index";

type ResendEnv = Pick<Env, "DB" | "EXPORT_WORKFLOW">;

export type NightlyResendResult =
  | { action: "not_due" }
  | { action: "nightly_not_failed"; day: string }
  | { action: "dispatched"; day: string; id: string }
  | { action: "already_dispatched"; day: string; id: string }
  | { action: "dispatch_failed"; day: string; id: string; error: string };

const FIRST_HOUR_UTC = 10;
const LAST_HOUR_UTC = 20;

/** The :00 ticks from 10:00 through 20:00 UTC, from the tick's scheduled time (not wall clock). */
export function nightlyResendDue(scheduledTime: number): boolean {
  const d = new Date(scheduledTime);
  const h = d.getUTCHours();
  return h >= FIRST_HOUR_UTC && h <= LAST_HOUR_UTC && d.getUTCMinutes() < 5;
}

export const resendInstanceId = (day: string) => `resend-${day}`;

export async function runNightlyResend(env: ResendEnv, scheduledTime: number): Promise<NightlyResendResult> {
  if (!nightlyResendDue(scheduledTime)) return { action: "not_due" };
  const day = new Date(scheduledTime).toISOString().slice(0, 10);
  const id = resendInstanceId(day);
  // One read: is today's nightly recorded dead, and has today's re-send
  // already started? exportSkipped is stored in details_json by
  // ExportWorkflow.run()'s ledger-run-completed step.
  const row = await env.DB.prepare(
    `SELECT
       EXISTS (SELECT 1 FROM sync_run_log
                WHERE run_id = ?1 AND event_type = 'run_completed'
                  AND (status = 'failed' OR json_extract(details_json, '$.exportSkipped') IS NOT NULL)) AS dead,
       EXISTS (SELECT 1 FROM sync_run_log WHERE run_id = ?2 AND event_type = 'run_started') AS started`,
  )
    .bind(`nightly-${day}`, id)
    .first<{ dead: number; started: number }>();
  if (!row?.dead) return { action: "nightly_not_failed", day };
  if (row.started) return { action: "already_dispatched", day, id };

  try {
    await env.EXPORT_WORKFLOW.create({ id, params: { exportOnly: true } });
    return { action: "dispatched", day, id };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/already.?exists|duplicate/i.test(msg)) return { action: "already_dispatched", day, id };
    console.error("nightly re-send: create failed", { id, error: msg });
    return { action: "dispatch_failed", day, id, error: msg.slice(0, 180) };
  }
}
