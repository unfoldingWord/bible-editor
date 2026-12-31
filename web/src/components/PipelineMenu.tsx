// Per-chapter trigger UI for bp-assistant pipelines (see
// docs/ai-pipeline-integration.md). Three pipeline types, ~1h each, run on
// the bot; we kick off and surface status via the bottom pill.

import { useEffect, useMemo, useState } from "react";
import {
  Button,
  Menu,
  MenuItem,
  ListItemText,
  Divider,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogContentText,
  DialogActions,
  CircularProgress,
  FormGroup,
  FormControlLabel,
  Checkbox,
  Box,
  TextField,
  Typography,
} from "@mui/material";
import AutoAwesomeIcon from "@mui/icons-material/AutoAwesome";
import CloudDownloadIcon from "@mui/icons-material/CloudDownload";
import { api, ApiError } from "../sync/api";
import { ImportFromDoor43Dialog } from "./ImportFromDoor43Dialog";
import type {
  PipelineChainStep,
  PipelineConflictBody,
  PipelineConflictExisting,
  PipelineRequestOptions,
  PipelineStartResponse,
  PipelineType,
} from "../sync/api";
import { getSessionKey, pipelineStore, type PipelineJob } from "../sync/pipelineStore";
import { currentPipelineUserId } from "../sync/pipelineSession";
import { AI_RUNS_ENABLED, AI_RUNS_OFF_TEXT } from "../lib/aiActions";
import { parsePipelineRange } from "../lib/refParser";
import { defaultNotesInput, jobScopeLabel, notesStartBlock } from "../lib/pipelineScope";

interface Props {
  book: string;
  chapter: number;
  onMessage?: (msg: string) => void;
  /** Called after a Door43 import completes so the parent can refetch the chapter. */
  onImported?: () => void;
}

interface PipelineOption {
  key: string;
  type: PipelineType;
  label: string;
  description: string;
  approxDuration: string;
  /**
   * When set, fires this pipeline plus a chain of cross-type follow-ups
   * after each step completes. The chapter lock holds across the full run.
   * Currently only used by the "Generate everything" macro.
   */
  followUpChain?: PipelineChainStep[];
}

const OPTIONS: PipelineOption[] = [
  {
    key: "generate",
    type: "generate",
    label: "Generate ULT + UST",
    description: "Aligned literal + simplified text and a draft issues list for the chapter.",
    approxDuration: "~60–100 min",
  },
  {
    key: "notes",
    type: "notes",
    label: "Write translation notes",
    description: "Translation notes (tn) for every verse in the chapter.",
    approxDuration: "~30–60 min",
  },
  {
    key: "tqs",
    type: "tqs",
    label: "Write translation questions",
    description: "Translation questions (tq) aligned to the current ULT/UST.",
    approxDuration: "~30–60 min",
  },
];

// Internal 4-checkbox state for the generate dialog. Maps to the wire shape
// (contract §3) at submit time via buildGenerateOptions. The contract's align
// flags are mutually exclusive within one call, so asymmetric combos
// (e.g. ULT-aligned + UST-not-aligned) are split into a parent call plus
// a server-side follow-up — see PipelineStartRequest.followUpOptions.
interface GenUiState {
  ult: boolean;
  ust: boolean;
  ultAlignment: boolean;
  ustAlignment: boolean;
}

const GEN_OPTS_LS = "bible-editor.pipeline.generate.options";
const DEFAULT_GEN_OPTS: GenUiState = {
  ult: true,
  ust: true,
  ultAlignment: true,
  ustAlignment: true,
};

function loadGenOpts(): GenUiState {
  try {
    const raw = localStorage.getItem(GEN_OPTS_LS);
    if (!raw) return DEFAULT_GEN_OPTS;
    const parsed = JSON.parse(raw) as Partial<GenUiState>;
    return {
      ult: parsed.ult ?? true,
      ust: parsed.ust ?? true,
      ultAlignment: parsed.ultAlignment ?? true,
      ustAlignment: parsed.ustAlignment ?? true,
    };
  } catch {
    return DEFAULT_GEN_OPTS;
  }
}

function saveGenOpts(opts: GenUiState) {
  try {
    localStorage.setItem(GEN_OPTS_LS, JSON.stringify(opts));
  } catch {
    /* private mode etc. */
  }
}

// Translate the UI state to the on-the-wire shape per the contract table.
// Returns a primary `options` plus an optional `followUpOptions` — the
// latter is only set when the user requested asymmetric alignment across
// ULT and UST (which the upstream can't express in a single call).
//
// Order for asymmetric: ULT first, then UST. Translators read ULT-first in
// the editor and the chapter is locked during the entire two-call sequence,
// so the visible order matches the reading order.
interface GenerateWireShape {
  options?: PipelineRequestOptions;
  followUpOptions?: PipelineRequestOptions;
}

function singleContentOptions(
  side: "ult" | "ust",
  aligned: boolean,
): PipelineRequestOptions {
  return aligned ? { contentTypes: [side] } : { contentTypes: [side], textOnly: true };
}

function buildGenerateWire(g: GenUiState): GenerateWireShape {
  if (g.ult && g.ust) {
    if (g.ultAlignment === g.ustAlignment) {
      // Symmetric — fits one call.
      return g.ultAlignment ? {} : { options: { textOnly: true } };
    }
    // Asymmetric — split into parent + follow-up. ULT first.
    return {
      options: singleContentOptions("ult", g.ultAlignment),
      followUpOptions: singleContentOptions("ust", g.ustAlignment),
    };
  }
  if (g.ult) return { options: singleContentOptions("ult", g.ultAlignment) };
  if (g.ust) return { options: singleContentOptions("ust", g.ustAlignment) };
  return {};
}

const TYPE_LABEL: Record<PipelineType, string> = {
  generate: "Generate ULT + UST",
  notes: "Translation notes",
  tqs: "Translation questions",
};

function relativeMinutes(seconds: number): string {
  const diff = Math.floor(Date.now() / 1000) - seconds;
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)} min`;
  return `${Math.floor(diff / 3600)}h ${Math.floor((diff % 3600) / 60)} min`;
}

export function PipelineMenu({ book, chapter, onMessage, onImported }: Props) {
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const [confirm, setConfirm] = useState<PipelineOption | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [activeJobs, setActiveJobs] = useState<PipelineJob[]>([]);
  const [genOpts, setGenOpts] = useState<GenUiState>(() => loadGenOpts());
  const [conflict, setConflict] = useState<PipelineConflictExisting | null>(null);
  // Verses in the run's range with a Text or Words checkoff the run would
  // clear; set while the "replace checked text?" confirmation is open.
  const [checkedCount, setCheckedCount] = useState<number | null>(null);
  const [refInput, setRefInput] = useState("");
  // True once the user has typed in the field; until then the field follows
  // defaultNotesInput as the job store changes (issue #1166).
  const [refTouched, setRefTouched] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  useEffect(() => pipelineStore.subscribe(setActiveJobs), []);

  // Re-load from localStorage whenever the dialog opens for a generate run, so
  // a change made in a different tab is reflected.
  // A fresh dialog starts untyped, so the prefill effect below owns the field.
  useEffect(() => {
    if (confirm?.type === "generate") setGenOpts(loadGenOpts());
    if (confirm) setRefTouched(false);
  }, [confirm, book, chapter]);

  const genNothingSelected = !genOpts.ult && !genOpts.ust;
  // Verse ranges ("36:10-15") are for the notes pipeline only (issue #1160):
  // the bot can rerun part of a chapter's notes, not part of a ULT/UST or tq run.
  // A run with a follow-up chain can't take one (the server refuses it), so the
  // field shows the same inline error and Start stays disabled.
  const allowVerses = confirm?.type === "notes" && !confirm.followUpChain;
  const refParsed = useMemo(
    () => parsePipelineRange(refInput, book, allowVerses),
    [refInput, book, allowVerses],
  );

  // "In progress" for the chapter = queued/dispatching/running/paused. A
  // failed or cancelled job covering the chapter must NOT disable the menu —
  // the translator re-triggers from here. Only the current user's own runs
  // disable the menu; another user's run must fall through to Start so the
  // server's enriched 409 surfaces the "Already running" conflict dialog
  // (the shared-queue list now includes foreign jobs, so filter them out).
  const me = currentPipelineUserId();
  const runningType = (type: PipelineType): PipelineJob | undefined =>
    activeJobs.find(
      (j) =>
        j.pipeline_type === type &&
        j.book === book &&
        j.start_chapter <= chapter &&
        j.end_chapter >= chapter &&
        j.state !== "done" &&
        j.state !== "failed" &&
        j.state !== "cancelled" &&
        (me == null || j.user_id === me),
    );
  // Notes can run on part of a chapter (issue #1160), and the server queues a
  // different verse range (or the whole chapter) behind a running one. So the
  // notes item stays open while a notes run is going, and only the dialog
  // blocks, when what the user typed is the same scope as their own active
  // run (issue #1166; same rule as findSameScopeJob in api/src/pipelines.ts),
  // or a multi-chapter span that includes it (see notesStartBlock).
  const ownNotesRun = confirm?.type === "notes" ? runningType("notes") : undefined;
  const hasOwnNotesRun = Boolean(ownNotesRun);
  // Until the user types, the field follows the store: empty while their own
  // notes run covers the chapter, the chapter otherwise. Re-applied when the
  // store catches up after the dialog opened, or when that run finishes; never
  // over typed input.
  useEffect(() => {
    if (confirm && !refTouched) setRefInput(defaultNotesInput(chapter, hasOwnNotesRun));
  }, [confirm, chapter, hasOwnNotesRun, refTouched]);
  // The field is empty because of ownNotesRun and nothing is typed yet: Start
  // stays disabled, the hint asks for a scope.
  const awaitingNotesScope = hasOwnNotesRun && refInput.trim() === "";
  const notesBlock =
    confirm?.type === "notes" && refParsed.ok
      ? notesStartBlock(
          activeJobs.filter(
            (j) =>
              j.pipeline_type === "notes" &&
              j.state !== "done" &&
              j.state !== "failed" &&
              j.state !== "cancelled" &&
              (me == null || j.user_id === me),
          ),
          {
            book: refParsed.range.book,
            startChapter: refParsed.range.startChapter,
            endChapter: refParsed.range.endChapter,
            verseRange:
              refParsed.range.verseStart !== undefined && refParsed.range.verseEnd !== undefined
                ? { start: refParsed.range.verseStart, end: refParsed.range.verseEnd }
                : null,
          },
        )
      : null;

  const close = () => setAnchorEl(null);

  const start = async (confirmCheckedVerses = false) => {
    if (!confirm) return;
    if (!refParsed.ok) return;
    const isMacro = Boolean(confirm.followUpChain);
    if (confirm.type === "generate" && !isMacro && genNothingSelected) return;
    const { book: rangeBook, startChapter, endChapter, verseStart, verseEnd } = refParsed.range;
    const chapters: number[] = [];
    for (let c = startChapter; c <= endChapter; c++) chapters.push(c);
    setCheckedCount(null);
    setSubmitting(true);
    try {
      // Generating ULT/UST replaces verse text and clears its Text/Words checkoffs.
      // Ask once for the whole range before starting any chapter's run (one
      // run per chapter, so a per-chapter refusal could start some and not
      // others). The server also refuses an unconfirmed run itself (409
      // checked_verses, handled below).
      if (
        !confirmCheckedVerses &&
        (confirm.type === "generate" || confirm.followUpChain?.some((s) => s.pipelineType === "generate"))
      ) {
        // A failed count must not block the run: fall through and let the
        // server's own 409 checked_verses gate ask instead.
        const count = await api
          .pipelineCheckedVerses(rangeBook, startChapter, endChapter)
          .then((r) => r.count)
          .catch(() => 0);
        if (count > 0) {
          setCheckedCount(count);
          return;
        }
      }
      let wire: GenerateWireShape = {};
      if (confirm.type === "generate" && !isMacro) {
        wire = buildGenerateWire(genOpts);
        saveGenOpts(genOpts);
      }
      let startedCount = 0;
      let lastRes: PipelineStartResponse | undefined;
      for (const ch of chapters) {
        const res = await pipelineStore.start({
          pipelineType: confirm.type,
          book: rangeBook,
          startChapter: ch,
          endChapter: ch,
          ...(verseStart !== undefined && verseEnd !== undefined ? { verseStart, verseEnd } : {}),
          sessionKey: getSessionKey(),
          ...(wire.options ? { options: wire.options } : {}),
          ...(wire.followUpOptions ? { followUpOptions: wire.followUpOptions } : {}),
          ...(confirm.followUpChain ? { followUpChain: confirm.followUpChain } : {}),
          ...(confirmCheckedVerses ? { confirmCheckedVerses: true } : {}),
        });
        lastRes = res;
        if (res.status !== "already_running") startedCount++;
      }
      const rangeLabel =
        verseStart !== undefined
          ? `${rangeBook} ${startChapter}:${verseStart}${verseEnd !== verseStart ? `-${verseEnd}` : ""}`
          : chapters.length === 1
            ? `${rangeBook} ${startChapter}`
            : `${rangeBook} ${startChapter}-${endChapter}`;
      if (startedCount > 0) {
        // Single-chapter run that didn't win the bot slot — it's waiting in
        // line. Surface the position instead of "Started".
        if (chapters.length === 1 && lastRes?.status === "queued") {
          const posText = lastRes.queuePosition
            ? ` — #${lastRes.queuePosition} in line`
            : " — waiting in line";
          onMessage?.(`Queued: ${confirm.label} for ${rangeLabel}${posText}`);
        } else {
          const suffix =
            chapters.length > 1
              ? ` (${startedCount} runs)`
              : isMacro
                ? ` (${1 + (confirm.followUpChain?.length ?? 0)} runs)`
                : wire.followUpOptions
                  ? " (2 runs)"
                  : "";
          onMessage?.(`Started: ${confirm.label} for ${rangeLabel}${suffix}`);
        }
      }
      // already_running: pipelineStore emits a focus event that opens the
      // status panel on the existing run — no toast needed.
      setConfirm(null);
    } catch (e) {
      if (e instanceof ApiError) {
        const body = e.body as
          | PipelineConflictBody
          | { error?: string; jobId?: string; count?: number }
          | undefined;
        if (e.status === 409 && body?.error === "checked_verses") {
          // A Text/Words check landed after the count above, or the count
          // failed. Confirming re-runs the
          // whole loop; chapters already started come back already_running.
          setCheckedCount((body as { count?: number }).count ?? 1);
        } else if (e.status === 409 && body?.error === "conflict") {
          const enriched = (body as PipelineConflictBody).existing;
          if (enriched) {
            setConflict(enriched);
            setConfirm(null);
          } else {
            // Conflict with a job started outside the editor (e.g. Zulip).
            // We have no metadata to show — fall back to the bare toast.
            onMessage?.(`Another translator already started this pipeline (job ${body.jobId ?? "unknown"}).`);
            setConfirm(null);
          }
        } else if (e.status === 401) {
          onMessage?.("Sign in to start a pipeline.");
        } else {
          onMessage?.(`Could not start: ${body?.error ?? e.message}`);
        }
      } else {
        onMessage?.("Could not start the pipeline. Check your connection and try again.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <Button
        size="small"
        variant="outlined"
        startIcon={<AutoAwesomeIcon fontSize="small" />}
        onClick={(e) => setAnchorEl(e.currentTarget)}
      >
        AI
      </Button>
      <Menu anchorEl={anchorEl} open={Boolean(anchorEl)} onClose={close}>
        {OPTIONS.map((opt) => {
          const running = runningType(opt.type);
          // Notes: a run on this chapter doesn't close the item; the dialog
          // blocks only the same scope (see notesBlock).
          const blocks = Boolean(running) && opt.type !== "notes";
          return (
            <MenuItem
              key={opt.key}
              disabled={blocks || !AI_RUNS_ENABLED}
              onClick={() => {
                close();
                setConfirm(opt);
              }}
            >
              <ListItemText
                primary={opt.label}
                secondary={
                  !AI_RUNS_ENABLED
                    ? running
                      ? `Running for ${jobScopeLabel(running)} (${running.state}). ${AI_RUNS_OFF_TEXT}`
                      : `${opt.description} ${AI_RUNS_OFF_TEXT}`
                    : running
                    ? blocks
                      ? `Already running (${running.state})`
                      : `Running for ${jobScopeLabel(running)} (${running.state}). ${
                          running.verse_range == null
                            ? "A verse range can queue behind it."
                            : running.verse_range === "invalid"
                              ? "A different scope can queue behind it."
                              : "Other verses can queue behind it."
                        }`
                    : `${opt.description} ${opt.approxDuration}`
                }
              />
            </MenuItem>
          );
        })}
        <Divider />
        <MenuItem
          onClick={() => {
            close();
            setImportOpen(true);
          }}
        >
          <CloudDownloadIcon fontSize="small" sx={{ mr: 1, color: "text.secondary" }} />
          <ListItemText
            primary="Import from Door43"
            secondary="Pull ULT/UST/TN/TQ/TWL — won't clobber local edits."
          />
        </MenuItem>
      </Menu>
      <ImportFromDoor43Dialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        book={book}
        currentChapter={chapter}
        onMessage={onMessage}
        onImported={onImported}
      />
      <Dialog open={Boolean(confirm)} onClose={() => !submitting && setConfirm(null)}>
        <DialogTitle>Start AI pipeline</DialogTitle>
        <DialogContent>
          <DialogContentText>
            {confirm
              ? `Run ${confirm.label}? ${confirm.approxDuration} per chapter — you can keep working in other chapters while it runs.`
              : ""}
          </DialogContentText>
          <Box sx={{ mt: 2, display: "flex", alignItems: "flex-start", gap: 1.5 }}>
            <Typography sx={{ pt: 1, fontWeight: 500 }}>{book}</Typography>
            <TextField
              label={allowVerses ? "Chapter, range, or verses" : "Chapter or range"}
              value={refInput}
              onChange={(e) => {
                setRefTouched(true);
                setRefInput(e.target.value.replace(/[^\d:-]/g, ""));
              }}
              disabled={submitting}
              fullWidth
              size="small"
              autoFocus
              error={(!refParsed.ok && !awaitingNotesScope) || Boolean(notesBlock)}
              inputProps={{ inputMode: allowVerses ? "text" : "numeric", pattern: "[0-9:\\-]*" }}
              helperText={
                awaitingNotesScope && ownNotesRun
                  ? `Your notes run for ${jobScopeLabel(ownNotesRun)} is ${ownNotesRun.state}. Type the verses for another run (e.g. ${chapter}:6-8), or ${chapter} for the whole chapter.`
                  : notesBlock?.kind === "same"
                  ? `Already running for ${jobScopeLabel(notesBlock.job)} (${notesBlock.job.state}). Pick other verses to queue another run.`
                  : notesBlock?.kind === "span"
                  ? `Your notes run for ${jobScopeLabel(notesBlock.job)} is ${notesBlock.job.state}, and this span would queue a whole-chapter rerun behind it. Start the other chapters on their own.`
                  : refParsed.ok
                  ? refParsed.range.verseStart !== undefined
                    ? `Runs once for ${refParsed.range.book} ${refParsed.range.startChapter}:${refParsed.range.verseStart}${refParsed.range.verseEnd !== refParsed.range.verseStart ? `-${refParsed.range.verseEnd}` : ""}. Notes outside these verses are left alone.`
                    : refParsed.range.startChapter === refParsed.range.endChapter
                    ? `Runs once for ${refParsed.range.book} ${refParsed.range.startChapter}.`
                    : `Runs ${refParsed.range.endChapter - refParsed.range.startChapter + 1} times across ${refParsed.range.book} ${refParsed.range.startChapter}-${refParsed.range.endChapter}.`
                  : refParsed.error
              }
            />
          </Box>
          {confirm?.type === "generate" && !confirm.followUpChain ? (
            <Box sx={{ mt: 2 }}>
              <DialogContentText sx={{ mb: 1, fontSize: "0.875rem" }}>
                What to generate:
              </DialogContentText>
              <FormGroup>
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={genOpts.ult}
                      onChange={(_, v) => setGenOpts((o) => ({ ...o, ult: v }))}
                      disabled={submitting}
                    />
                  }
                  label="ULT (literal text)"
                />
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={genOpts.ultAlignment}
                      onChange={(_, v) => setGenOpts((o) => ({ ...o, ultAlignment: v }))}
                      disabled={submitting || !genOpts.ult}
                    />
                  }
                  label="ULT alignment"
                  sx={{ ml: 3 }}
                />
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={genOpts.ust}
                      onChange={(_, v) => setGenOpts((o) => ({ ...o, ust: v }))}
                      disabled={submitting}
                    />
                  }
                  label="UST (simplified text)"
                />
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={genOpts.ustAlignment}
                      onChange={(_, v) => setGenOpts((o) => ({ ...o, ustAlignment: v }))}
                      disabled={submitting || !genOpts.ust}
                    />
                  }
                  label="UST alignment"
                  sx={{ ml: 3 }}
                />
              </FormGroup>
              {genOpts.ult && genOpts.ust && genOpts.ultAlignment !== genOpts.ustAlignment ? (
                <DialogContentText sx={{ mt: 1, fontSize: "0.75rem", fontStyle: "italic" }}>
                  Asymmetric alignment: runs as two pipelines back-to-back (ULT first).
                </DialogContentText>
              ) : null}
              {genNothingSelected ? (
                <DialogContentText sx={{ mt: 1, fontSize: "0.8125rem", color: "warning.main" }}>
                  Select at least one of ULT or UST.
                </DialogContentText>
              ) : null}
            </Box>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirm(null)} disabled={submitting}>
            Cancel
          </Button>
          <Button
            onClick={() => void start()}
            variant="contained"
            disabled={
              submitting ||
              !refParsed.ok ||
              Boolean(notesBlock) ||
              (confirm?.type === "generate" &&
                !confirm.followUpChain &&
                genNothingSelected)
            }
            startIcon={submitting ? <CircularProgress size={14} /> : undefined}
          >
            Start
          </Button>
        </DialogActions>
      </Dialog>
      <Dialog open={checkedCount !== null} onClose={() => !submitting && setCheckedCount(null)}>
        <DialogTitle>Replace checked-off verses?</DialogTitle>
        <DialogContent>
          <DialogContentText>
            {checkedCount === 1
              ? "1 verse in this range has Text or Words checked off."
              : `${checkedCount} verses in this range have Text or Words checked off.`}{" "}
            Generating will replace their text and clear those checks. Continue?
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setCheckedCount(null)} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={() => void start(true)} variant="contained" color="warning" disabled={submitting}>
            Continue
          </Button>
        </DialogActions>
      </Dialog>
      <Dialog open={Boolean(conflict)} onClose={() => setConflict(null)}>
        <DialogTitle>Already running</DialogTitle>
        <DialogContent>
          {conflict && (
            <>
              <DialogContentText>
                {conflict.started_by_username
                  ? `${conflict.started_by_username} started `
                  : "Someone already started "}
                <strong>{TYPE_LABEL[conflict.pipeline_type]}</strong> for{" "}
                <strong>{jobScopeLabel(conflict)}</strong>{" "}
                {relativeMinutes(conflict.created_at)} ago.
              </DialogContentText>
              <DialogContentText sx={{ mt: 1, fontSize: "0.875rem" }}>
                State: <strong>{conflict.state}</strong>
                {conflict.current_skill ? ` · ${conflict.current_skill}` : ""}
                {` · updated ${relativeMinutes(conflict.updated_at)} ago`}
              </DialogContentText>
              <DialogContentText sx={{ mt: 1, fontSize: "0.8125rem", fontStyle: "italic" }}>
                This chapter is locked while the pipeline runs. You can keep
                editing other chapters; the AI output will overwrite this one
                when it completes.
              </DialogContentText>
            </>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConflict(null)}>Close</Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
