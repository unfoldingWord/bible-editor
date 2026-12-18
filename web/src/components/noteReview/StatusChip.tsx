// Small status chips for the note review list. Colors come from the theme
// (success / warning / error / divider) and the brand blue, never fixed greys,
// so they read in light and dark mode.

import Chip from "@mui/material/Chip";
import Tooltip from "@mui/material/Tooltip";
import { alpha, useTheme } from "@mui/material/styles";
import { STATE_LABEL, type RowState } from "../../lib/noteReview";

export const INSPIRE = "#31ADE3";
const CULTIVATE = "#70C9CC";

const HELP: Record<RowState, string> = {
  review: "Nobody has decided this note yet.",
  saved: "An edit was saved but not approved, so the note in Bible Editor is unchanged.",
  notRecorded: "The text is already in the note, but the approval wasn't recorded. Approve it to record it.",
  approved: "The AI rewrite is now the note.",
  approvedEdited: "An edited version of the rewrite is now the note.",
  kept: "The original note was kept and the AI rewrite was not used.",
  removed: "The note will be deleted. Undo brings it back until the nightly sync.",
  gone: "This note was deleted in Bible Editor, outside this review.",
};

// One chip per row: the row's state, in the same words used everywhere.
export function StateChip({ state }: { state: RowState }) {
  const theme = useTheme();
  const color =
    state === "approved" || state === "approvedEdited"
      ? theme.palette.success.main
      : state === "saved"
        ? INSPIRE
        : state === "kept"
          ? CULTIVATE
          : state === "removed" || state === "gone"
            ? theme.palette.error.main
            : state === "notRecorded"
              ? theme.palette.warning.main
              : theme.palette.text.secondary;
  return (
    <Tooltip title={HELP[state]}>
      <Chip
        size="small"
        label={STATE_LABEL[state]}
        data-review-state={state}
        sx={{
          height: 20,
          fontSize: "0.6875rem",
          fontWeight: 700,
          color: "text.primary",
          bgcolor: alpha(color, state === "review" ? 0.12 : 0.28),
          border: "1px solid",
          borderColor: alpha(color, 0.6),
        }}
      />
    </Tooltip>
  );
}

export function ChangedChip() {
  const theme = useTheme();
  return (
    <Tooltip title="This note changed in Bible Editor after it was imported for review, or was edited after the AI made its copy. Check that approving doesn't undo that edit.">
      <Chip
        size="small"
        label="Changed since import"
        sx={{
          height: "auto",
          minHeight: 20,
          fontSize: "0.6875rem",
          fontWeight: 700,
          color: theme.palette.text.primary,
          bgcolor: alpha(theme.palette.warning.main, 0.25),
          border: "1px solid",
          borderColor: alpha(theme.palette.warning.main, 0.7),
          "& .MuiChip-label": { whiteSpace: "normal", paddingBlock: "1px" },
        }}
      />
    </Tooltip>
  );
}

const KINDLE = "#E59D33";

// Known AI tags get a color and a plain explanation; any other tag shows as is.
const TAG_STYLE: Record<string, { color: string; help: string }> = {
  "needs alternate translation": {
    color: KINDLE,
    help: "The AI couldn't write a good alternate translation. Add one before approving.",
  },
  "issue changed": {
    color: INSPIRE,
    help: "The AI changed what this note is about (often its type). Check that the new note still fits the quote.",
  },
  "human review": {
    color: CULTIVATE,
    help: "The AI asks a person to check this note carefully.",
  },
};

export function TagChip({ tag }: { tag: string }) {
  const theme = useTheme();
  const style = TAG_STYLE[tag];
  const color = style?.color ?? theme.palette.text.secondary;
  return (
    <Tooltip title={style?.help ?? "A tag the AI added to this note."}>
      <Chip
        size="small"
        label={tag}
        data-review-tag={tag}
        sx={{
          height: 18,
          fontSize: "0.625rem",
          fontWeight: 700,
          color: "text.primary",
          bgcolor: alpha(color, 0.18),
          border: "1px solid",
          borderColor: alpha(color, 0.7),
        }}
      />
    </Tooltip>
  );
}

export function FlaggedChip() {
  const theme = useTheme();
  return (
    <Tooltip title="The AI did not rewrite this note, but asks a person to check it. Keep it if it is fine, or edit it.">
      <Chip
        size="small"
        label="Not rewritten"
        data-review-flagged=""
        sx={{
          height: 18,
          fontSize: "0.625rem",
          fontWeight: 700,
          color: "text.primary",
          bgcolor: "transparent",
          border: "1px dashed",
          borderColor: theme.palette.text.secondary,
        }}
      />
    </Tooltip>
  );
}
