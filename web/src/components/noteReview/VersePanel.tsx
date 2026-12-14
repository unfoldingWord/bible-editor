// The current note's verse in three columns side by side: ULT | UST | the
// original language (UHB for the Old Testament, UGNT for the New Testament).
// Three equal columns, stacked below 900px.

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { alpha } from "@mui/material/styles";
import type { ChapterPayload } from "../../sync/api";
import { ORIGINAL_FONT_STACK, highlightSplit, pickVersionKey, verseTextFor } from "../../lib/noteReview";

const KINDLE = "#E59D33";

function Column({
  label,
  text,
  dir,
  quote,
}: {
  label: string;
  text: string;
  dir?: "rtl" | "ltr";
  quote?: string | null;
}) {
  const split = quote ? highlightSplit(text, quote) : null;
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography
        component="div"
        sx={{ fontSize: "0.6875rem", fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "text.secondary" }}
      >
        {label}
      </Typography>
      <Typography
        component="p"
        dir={dir ?? "auto"}
        lang={dir === "rtl" ? "he" : undefined}
        data-review-verse={label}
        sx={{ m: 0, fontSize: "1rem", lineHeight: 1.55, textAlign: "start", unicodeBidi: "isolate", ...(dir === "rtl" || dir === "ltr" ? { fontFamily: ORIGINAL_FONT_STACK } : {}) }}
      >
        {text === "" ? (
          <Box component="em" sx={{ color: "text.secondary" }}>
            —
          </Box>
        ) : split ? (
          <>
            {split.before}
            <Box component="span" sx={{ bgcolor: alpha(KINDLE, 0.35), borderRadius: "3px" }}>
              {split.match}
            </Box>
            {split.after}
          </>
        ) : (
          text
        )}
      </Typography>
    </Box>
  );
}

export function VersePanel({
  versesByVersion,
  verse,
  quote,
  loading,
}: {
  versesByVersion: ChapterPayload["verses"] | null;
  verse: number | null;
  quote: string | null;
  loading: boolean;
}) {
  const keys = versesByVersion ? Object.keys(versesByVersion) : [];
  const ult = pickVersionKey(keys, ["ULT"]);
  const ust = pickVersionKey(keys, ["UST"]);
  const orig = pickVersionKey(keys, ["UHB", "UGNT"]);
  const text = (k: string | null) =>
    k && versesByVersion && verse != null ? verseTextFor(versesByVersion[k], verse) : "";
  return (
    <Box
      data-review-verse-panel=""
      sx={{
        bgcolor: "background.paper",
        border: "1px solid",
        borderColor: "divider",
        borderRadius: "10px 10px 0 0",
        paddingInline: 1.5,
        paddingBlock: 1,
        maxHeight: "36vh",
        overflowY: "auto",
        display: "grid",
        gridTemplateColumns: { xs: "1fr", md: "repeat(3, minmax(0, 1fr))" },
        gap: { xs: 1, md: 2 },
      }}
    >
      {verse == null ? (
        <Typography variant="body2" color="text.secondary" sx={{ gridColumn: "1 / -1" }}>
          {loading ? "Loading the verse…" : "No note selected."}
        </Typography>
      ) : (
        <>
          <Column label="ULT" text={text(ult)} />
          <Column label="UST" text={text(ust)} />
          <Column
            label={orig ? orig.toUpperCase() : "Original"}
            text={text(orig)}
            dir={orig?.toUpperCase() === "UHB" ? "rtl" : "ltr"}
            quote={quote}
          />
        </>
      )}
    </Box>
  );
}
