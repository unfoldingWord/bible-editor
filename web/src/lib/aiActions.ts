// Benjamin, 2026-12-31: every AI action except a note's "Suggest" (quick note)
// is greyed out. Covers starting a pipeline run, resuming a paused one, and
// queuing a note as a Hint for the next run. Cancel / Force stop stay live so
// a run already in flight can still be stopped. This is UI only: the API still
// accepts these calls. Set to true to turn the actions back on.
export const AI_RUNS_ENABLED: boolean = false;

export const AI_RUNS_OFF_TEXT = "Turned off for now.";
