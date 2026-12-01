import { useState } from "react";
import { Box, IconButton, Tooltip } from "@mui/material";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import { ConfirmDialog } from "./ConfirmDialog";
import type { BodyFootnote } from "../lib/footnotes";

// The footnotes in a verse body (#1490). The verse's editable text never shows
// a footnote, so without this band a translator cannot see one at all. Each
// note shows its text; when the verse is editable, a delete button removes it
// (after a confirm, since the note is otherwise invisible). Editing and adding
// notes are #1492.
//
// Shared by all three scripture modes, placed next to SectionHeaderBand at each
// site. `inline` keeps the chips in the text flow for the columns view, where a
// block band would split the paragraph.
export function FootnoteBand({
  notes,
  onDelete,
  inline = false,
}: {
  notes: BodyFootnote[];
  onDelete?: (index: number) => void;
  inline?: boolean;
}) {
  const [pending, setPending] = useState<number | null>(null);
  if (notes.length === 0) return null;
  const chips = notes.map((n, i) => (
    <Box
      key={`fn-${i}`}
      component="span"
      data-testid="footnote-chip"
      sx={{
        display: "inline-flex",
        alignItems: "center",
        gap: 0.5,
        mr: 0.5,
        my: 0.25,
        pl: 0.5,
        pr: onDelete ? 0 : 0.5,
        fontSize: 11,
        lineHeight: 1.6,
        color: "#014263",
        border: "1px solid",
        borderColor: "divider",
        borderRadius: 0.5,
        bgcolor: "rgba(112, 201, 204, 0.12)",
        verticalAlign: "1px",
      }}
    >
      <Box component="span" sx={{ fontFamily: "Consolas, Menlo, monospace", opacity: 0.7 }}>{`\\${n.tag}`}</Box>
      <Box component="span" sx={{ fontStyle: "italic" }}>{n.text || "(empty note)"}</Box>
      {n.openPhrase && (
        // A quiet hint, not an alert (#1498): the note opens a phrase marker
        // and never closes it. USFM 3 allows that, so nothing else flags it.
        <Tooltip title={`This footnote leaves a \\${n.openPhrase} phrase unclosed`}>
          <Box
            component="span"
            data-testid="footnote-open-phrase"
            aria-label={`Unclosed \\${n.openPhrase} phrase`}
            sx={{ display: "inline-flex", color: "#E59D33", cursor: "help" }}
          >
            <WarningAmberIcon sx={{ fontSize: 13 }} />
          </Box>
        </Tooltip>
      )}
      {onDelete && (
        <Tooltip title="Delete this footnote">
          <IconButton
            size="small"
            aria-label="Delete footnote"
            onClick={() => setPending(i)}
            sx={{ p: 0.25 }}
          >
            <DeleteOutlineIcon sx={{ fontSize: 14 }} />
          </IconButton>
        </Tooltip>
      )}
    </Box>
  ));
  return (
    <>
      {inline ? chips : <Box sx={{ mt: 0.5 }}>{chips}</Box>}
      <ConfirmDialog
        open={pending !== null}
        title="Delete this footnote?"
        description={pending !== null ? notes[pending]?.text : undefined}
        confirmLabel="delete"
        onCancel={() => setPending(null)}
        onConfirm={() => {
          if (pending !== null) onDelete?.(pending);
          setPending(null);
        }}
      />
    </>
  );
}
