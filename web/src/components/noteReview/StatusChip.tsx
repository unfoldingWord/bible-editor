// Small status chips for the note review list. Colors come from the theme
// (success / warning / error / divider) and the brand blue, never fixed greys,
// so they read in light and dark mode.

import Chip from "@mui/material/Chip";
import Tooltip from "@mui/material/Tooltip";
import { alpha, useTheme } from "@mui/material/styles";
import type { ReviewStatus } from "../../lib/noteReview";

export const INSPIRE = "#31ADE3";

const LABELS: Record<ReviewStatus, string> = {
  pending: "Pending",
  approved: "Approved",
  edited: "Edited",
  kept: "Kept current",
};

export function ReviewStatusChip({ status }: { status: ReviewStatus }) {
  const theme = useTheme();
  const color =
    status === "approved"
      ? theme.palette.success.main
      : status === "edited"
        ? INSPIRE
        : theme.palette.text.secondary;
  return (
    <Chip
      size="small"
      label={LABELS[status]}
      sx={{
        height: 20,
        fontSize: "0.6875rem",
        fontWeight: 700,
        color: theme.palette.mode === "dark" ? color : theme.palette.text.primary,
        bgcolor: alpha(color, status === "pending" ? 0.12 : 0.28),
        border: "1px solid",
        borderColor: alpha(color, 0.6),
      }}
    />
  );
}

export function GoneChip() {
  const theme = useTheme();
  return (
    <Chip
      size="small"
      label="Note deleted"
      sx={{
        height: 20,
        fontSize: "0.6875rem",
        fontWeight: 700,
        color: theme.palette.text.primary,
        bgcolor: alpha(theme.palette.error.main, 0.2),
        border: "1px solid",
        borderColor: alpha(theme.palette.error.main, 0.6),
      }}
    />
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

// A reviewer saved an edit but has not approved it (tn_rows is untouched).
export function DraftChip() {
  return (
    <Tooltip title="A reviewer saved an edit. It is not approved yet, so the note in Bible Editor is unchanged.">
      <Chip
        size="small"
        label="Edited, not approved"
        sx={{
          height: 20,
          fontSize: "0.6875rem",
          fontWeight: 700,
          color: "text.primary",
          bgcolor: alpha(INSPIRE, 0.28),
          border: "1px solid",
          borderColor: alpha(INSPIRE, 0.6),
        }}
      />
    </Tooltip>
  );
}

// The note already holds the rewrite but the approval was never recorded.
export function NotRecordedChip() {
  const theme = useTheme();
  return (
    <Tooltip title="The rewrite is already in the note, but the decision wasn't recorded. Approve it to record it.">
      <Chip
        size="small"
        label="Saved, not recorded"
        sx={{
          height: 20,
          fontSize: "0.6875rem",
          fontWeight: 700,
          color: theme.palette.text.primary,
          bgcolor: alpha(theme.palette.warning.main, 0.25),
          border: "1px solid",
          borderColor: alpha(theme.palette.warning.main, 0.7),
        }}
      />
    </Tooltip>
  );
}
