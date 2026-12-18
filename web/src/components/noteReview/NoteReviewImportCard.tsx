// Admin card: import an AI note rewrite branch from Door43 into the review
// queue, one book at a time. The result is shown as plain lines.

import { useState } from "react";
import Alert from "@mui/material/Alert";
import Button from "@mui/material/Button";
import MenuItem from "@mui/material/MenuItem";
import Paper from "@mui/material/Paper";
import Select from "@mui/material/Select";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import { api, type NoteReviewImportResult } from "../../sync/api";
import { bookName } from "../../lib/bookNames";
import { importErrorMessage, importSummaryLines, otherColumnsChangedLine } from "../../lib/noteReview";

export function NoteReviewImportCard({ bookOptions }: { bookOptions: string[] }) {
  const [book, setBook] = useState("");
  const [branch, setBranch] = useState("");
  const [base, setBase] = useState("");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<NoteReviewImportResult | null>(null);

  // The AI branches are named tn-modernize-<BOOK>: picking a book fills that in,
  // unless someone typed another branch name.
  const pickBook = (next: string) => {
    setBook(next);
    if (branch.trim() === "" || /^tn-modernize-[A-Z0-9]+$/.test(branch.trim())) setBranch(next ? `tn-modernize-${next}` : "");
  };

  const canImport = !!book && branch.trim() !== "" && !running;

  const doImport = () => {
    if (!canImport) return;
    setRunning(true);
    setError(null);
    setResult(null);
    const trimmedBase = base.trim();
    api
      .importNoteReview(book, { branch: branch.trim(), ...(trimmedBase ? { base: trimmedBase } : {}) })
      .then(setResult)
      .catch((e) => setError(importErrorMessage(e)))
      .finally(() => setRunning(false));
  };

  return (
    <Paper variant="outlined" sx={{ p: 2 }} data-testid="note-review-import">
      <Typography variant="subtitle1" sx={{ mb: 0.5 }}>
        AI note rewrites
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
        Reads a branch of the Door43 tN repository and queues each note the AI rewrote for review. Notes are only
        read from the branch, never changed there.
      </Typography>
      <Stack spacing={1.5} sx={{ maxWidth: 520 }}>
        <Select size="small" displayEmpty value={book} onChange={(e) => pickBook(e.target.value)} inputProps={{ "aria-label": "Book" }}>
          <MenuItem value="">(choose a book)</MenuItem>
          {bookOptions.map((b) => (
            <MenuItem key={b} value={b}>
              {b} — {bookName(b)}
            </MenuItem>
          ))}
        </Select>
        <TextField size="small" label="Branch" value={branch} onChange={(e) => setBranch(e.target.value)} />
        <TextField
          size="small"
          label="Base commit (optional)"
          value={base}
          onChange={(e) => setBase(e.target.value)}
          helperText="A full 40-character commit ID. Leave empty to work it out from the branch."
        />
        <Button variant="contained" disabled={!canImport} onClick={doImport} sx={{ alignSelf: "flex-start" }}>
          {running ? "Importing…" : "Import"}
        </Button>
        {error && <Alert severity="error">{error}</Alert>}
        {result && (
          <Alert severity="success" data-testid="note-review-import-result">
            <Stack spacing={0.25}>
              {importSummaryLines(result.counts).map((line) => (
                <Typography key={line} variant="body2">
                  {line}
                </Typography>
              ))}
              {result.otherColumnsChanged.length > 0 && (
                <Typography variant="body2">
                  {otherColumnsChangedLine(result.otherColumnsChanged)}
                </Typography>
              )}
            </Stack>
          </Alert>
        )}
      </Stack>
    </Paper>
  );
}
