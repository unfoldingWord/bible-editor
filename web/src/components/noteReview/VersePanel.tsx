// The current note's verse: its number at the far left, then three columns
// side by side: ULT | UST | the original language (UHB for the Old Testament,
// UGNT for the New Testament). Stacked below 900px.

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { alpha, useTheme } from "@mui/material/styles";
import type { ChapterPayload, VerseDto } from "../../sync/api";
import { ORIGINAL_FONT_STACK, highlightSplit, pickVersionKey, verseTextFor } from "../../lib/noteReview";
import { renderHighlightedHTML } from "../../lib/highlight";
import { markHighlightSx } from "../../lib/highlightStyles";
import { rowHighlightsFor } from "../../lib/verseRange";

const KINDLE = "#E59D33";

function Column({
  label,
  text,
  dir,
  quote,
  html,
  small,
}: {
  label: string;
  text: string;
  dir?: "rtl" | "ltr";
  quote?: string | null;
  /** The verse drawn from its word data with the note's words marked, the
   *  way the main editor marks them. Null when nothing could be marked. */
  html?: string | null;
  small?: boolean;
}) {
  const theme = useTheme();
  const split = !html && quote ? highlightSplit(text, quote) : null;
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography
        component="div"
        sx={{ fontSize: "0.6875rem", fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "text.secondary" }}
      >
        {label}
      </Typography>
      <Typography
        component="div"
        dir={dir ?? "auto"}
        lang={dir === "rtl" ? "he" : undefined}
        data-review-verse={label.split(" ")[0]}
        sx={{ m: 0, fontSize: small ? "0.875rem" : "1rem", lineHeight: small ? 1.45 : 1.55, textAlign: "start", unicodeBidi: "isolate", ...(dir === "rtl" || dir === "ltr" ? { fontFamily: ORIGINAL_FONT_STACK } : {}), ...markHighlightSx(theme.palette.mode) }}
        {...(html ? { dangerouslySetInnerHTML: { __html: html } } : {})}
      >
        {html ? undefined : text === "" ? (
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

// The verse row holding verse `v` (a bridge row covers several verses).
function verseRowFor(verses: Record<number, VerseDto> | undefined, v: number): VerseDto | undefined {
  if (!verses) return undefined;
  const rows = Object.values(verses);
  return rows.find((r) => r.verse === v) ?? rows.find((r) => r.verse_end != null && r.verse <= v && v <= r.verse_end);
}

// The verse with the note's quote marked: in the original by the words
// themselves, in ULT/UST by the words aligned to them. Null when the verse has
// no word data or nothing matched, so the caller falls back to plain text.
function markedHtml(
  versesByVersion: ChapterPayload["verses"],
  key: string,
  origKey: string | null,
  verse: number,
  quote: string,
  occurrence: number | null,
): string | null {
  const row = verseRowFor(versesByVersion[key], verse);
  const verseObjects = (row?.content as { verseObjects?: unknown[] } | null)?.verseObjects;
  if (!row || !Array.isArray(verseObjects)) return null;
  const source = origKey ? versesByVersion[origKey] : undefined;
  const marks = rowHighlightsFor(key.toUpperCase(), row, quote, occurrence, source, verse);
  return marks.size > 0 ? renderHighlightedHTML(verseObjects, marks) : null;
}

export function VersePanel({
  versesByVersion,
  verse,
  quote,
  occurrence = null,
  loading,
  inline,
}: {
  versesByVersion: ChapterPayload["verses"] | null;
  verse: number | null;
  quote: string | null;
  occurrence?: number | null;
  loading: boolean;
  /** Drawn above its verse's notes in the list, not pinned at the top. */
  inline?: boolean;
}) {
  const keys = versesByVersion ? Object.keys(versesByVersion) : [];
  const ult = pickVersionKey(keys, ["ULT"]);
  const ust = pickVersionKey(keys, ["UST"]);
  const orig = pickVersionKey(keys, ["UHB", "UGNT"]);
  const text = (k: string | null) =>
    k && versesByVersion && verse != null ? verseTextFor(versesByVersion[k], verse) : "";
  // A bridged verse (\v 6-7) says so in its label: its text covers both verses.
  const labelFor = (k: string | null, name: string) => {
    const row = k && versesByVersion && verse != null ? verseRowFor(versesByVersion[k], verse) : undefined;
    return row?.verse_end != null && row.verse_end !== row.verse ? `${name} ${row.verse}–${row.verse_end}` : name;
  };
  const marked = (k: string | null) =>
    k && quote && versesByVersion && verse != null ? markedHtml(versesByVersion, k, orig, verse, quote, occurrence) : null;
  return (
    <Box
      data-review-verse-panel={inline ? "inline" : "top"}
      sx={{
        ...(inline
          ? {
              bgcolor: (t) => alpha(t.palette.text.primary, t.palette.mode === "dark" ? 0.06 : 0.035),
              borderBottom: "1px solid",
              borderColor: "divider",
              paddingInline: 1.5,
              paddingBlock: 0.75,
            }
          : {
              bgcolor: "background.paper",
              border: "1px solid",
              borderColor: "divider",
              borderRadius: "10px 10px 0 0",
              paddingInline: 1.5,
              paddingBlock: 1,
              maxHeight: "36vh",
              overflowY: "auto",
            }),
        display: "grid",
        // The verse number first, at the far left, then the three versions.
        // The number's column grows to fit three digits (PSA 119:176).
        gridTemplateColumns: { xs: "1fr", md: "minmax(2.25rem, max-content) repeat(3, minmax(0, 1fr))" },
        gap: { xs: 1, md: 2 },
      }}
    >
      {verse == null ? (
        <Typography variant="body2" color="text.secondary" sx={{ gridColumn: "1 / -1" }}>
          {loading ? "Loading the verse…" : "No note selected."}
        </Typography>
      ) : (
        <>
          <Typography
            component="div"
            data-review-verse-number={verse}
            aria-label={`Verse ${verse}`}
            sx={{ fontSize: inline ? "1.25rem" : "1.5rem", fontWeight: 700, lineHeight: 1.1, color: "text.secondary", paddingBlockStart: "2px" }}
          >
            {verse}
          </Typography>
          <Column label={labelFor(ult, "ULT")} text={text(ult)} html={marked(ult)} small={inline} />
          <Column label={labelFor(ust, "UST")} text={text(ust)} html={marked(ust)} small={inline} />
          <Column
            small={inline}
            label={labelFor(orig, orig ? orig.toUpperCase() : "Original")}
            text={text(orig)}
            html={marked(orig)}
            dir={orig?.toUpperCase() === "UHB" ? "rtl" : "ltr"}
            quote={quote}
          />
        </>
      )}
    </Box>
  );
}
