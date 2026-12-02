// Issue #1503 (Benjamin's option B): when a nightly run dies part way, send
// the books that are ready to Door43 later the same day instead of waiting a
// night.
//
// Runs on the 10:00 UTC tick of the existing */5 poll cron (index.ts), right
// after the dead-run detector (nightlyRunWatch.ts) in the same tick. 10:00 is
// clear of the only fixed-time Door43 job, the 09:00 UTC merge sweep
// (`merge-be-prs.yaml` in the en_* repos; see the issue's re-triage comment).
//
// It starts a re-send only when the run whose id is exactly
// `nightly-<this tick's UTC day>` has a failed `run_completed` row in
// sync_run_log. That row is written by the detector for a run that died
// without recording it, and by the run's own catch in ExportWorkflow.run()
// when it threw; both mean the run died. Matching the exact id keeps a death
// recorded on a later day (a run that hung and errored the next day) from
// starting a re-send then.
//
// The re-send is an ExportWorkflow instance with `exportOnly` (no Door43→D1
// sync; every export gate kept, see ExportParams.exportOnly) and the fixed id
// `resend-<day>`, so a second create for the same day fails on the duplicate
// id and the re-send starts at most once. The id is outside the detector's
// `nightly-%` query, so a re-send that itself dies starts nothing further.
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

/** The 10:00 UTC tick, from the tick's scheduled time (not wall clock). */
export function nightlyResendDue(scheduledTime: number): boolean {
  const d = new Date(scheduledTime);
  return d.getUTCHours() === 10 && d.getUTCMinutes() < 5;
}

export const resendInstanceId = (day: string) => `resend-${day}`;

export async function runNightlyResend(env: ResendEnv, scheduledTime: number): Promise<NightlyResendResult> {
  if (!nightlyResendDue(scheduledTime)) return { action: "not_due" };
  const day = new Date(scheduledTime).toISOString().slice(0, 10);
  const failed = await env.DB.prepare(
    `SELECT 1 AS x FROM sync_run_log
      WHERE run_id = ?1 AND event_type = 'run_completed' AND status = 'failed'
      LIMIT 1`,
  )
    .bind(`nightly-${day}`)
    .first<{ x: number }>();
  if (!failed) return { action: "nightly_not_failed", day };

  const id = resendInstanceId(day);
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
