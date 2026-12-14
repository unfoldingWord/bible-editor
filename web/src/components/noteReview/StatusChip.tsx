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
