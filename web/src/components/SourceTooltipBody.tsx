// Shared tooltip body for hovering Hebrew/Greek source words. Used by both
// the aligner (verse strip + alignment-card source rows) and the main
// scripture UHB display. Falls back to lemma/POS from the USFM \w
// attributes when the UHAL/UGL row is missing a gloss/definition; says so
// explicitly when we have no entry at all.

import { useEffect, useState } from "react";
import { Box, Divider, Fade } from "@mui/material";
import type { SourceWord } from "../lib/alignment";
import type { LexiconEntry } from "../hooks/useLexicon";
import { decodeMorph, morphemeText } from "../lib/morph";
import { directionForText } from "../lib/direction";

interface Props {
  source: SourceWord;
  lex: LexiconEntry | null;
  twHint?: string | null;
  // When set, a faint "double-click to pin" affordance fades in at the bottom
  // after the tooltip has been hovered ~1.5s — discoverability without clutter.
  // Only the hover Tooltip passes this; the pinned box (already pinned) omits it.
  pinHint?: boolean;
}

// Fades in after a dwell so it doesn't compete with the lexical content the
// instant the tooltip opens. Remounts (and resets its timer) on each new hover
// because the Tooltip rebuilds its title content per word. Its room is reserved
// from the start: the box is placed by its measured size, so it must not grow.
function PinHint() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setShow(true), 1500);
    return () => clearTimeout(t);
  }, []);
  return (
    <Fade in={show} timeout={400}>
      <Box
        sx={{
          mt: 0.75,
          pt: 0.5,
          borderTop: "1px solid rgba(255,255,255,0.12)",
          fontSize: 12.5,
          textAlign: "center",
          fontStyle: "italic",
          opacity: 0.6,
        }}
      >
        double-click to pin
      </Box>
    </Fade>
  );
}

// UHAL/UGL `definition` ships as a single text blob with inline "Meaning:",
// "Usage:", "Source:", and sometimes "Compare ..." markers. Splitting them
// into labeled sections is the whole point of the tooltip redesign — the raw
// blob is dense and hard to scan.
function parseDefinition(raw: string | null | undefined): Array<{ label: string; body: string }> {
  if (!raw) return [];
  const text = raw.trim();
  const pattern = /\b(Meaning|Usage|Source|Compare)\b:?\s+/g;
  const matches = [...text.matchAll(pattern)];
  if (matches.length === 0) return [{ label: "", body: text }];
  const out: Array<{ label: string; body: string }> = [];
  const first = matches[0].index ?? 0;
  if (first > 0) {
    const pre = text.slice(0, first).trim();
    if (pre) out.push({ label: "", body: pre });
  }
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? text.length) : text.length;
    const body = text.slice(start, end).trim().replace(/[;,]\s*$/, "");
    if (body) out.push({ label: m[1], body });
  }
  return out;
}

export function SourceTooltipBody({ source, lex, twHint, pinHint }: Props) {
  const lemma = lex?.lemma || source.lemma || "—";
  const pos = lex?.part_of_speech || source.morph || "—";
  const sections = parseDefinition(lex?.definition);
  const hasEntry = !!(lex?.gloss || lex?.definition);

  // In-context morphology from the word's x-morph — distinct from the lemma POS
  // above. The chain skips the pronominal suffix (called out separately below).
  const decoded = decodeMorph(source.morph);
  // The lemma is the one Hebrew-or-Greek run inside an otherwise LTR (English
  // labels/glosses) tooltip; its own script decides its direction so a
  // Hebrew lemma isolates correctly wherever this tooltip is used (#843).
  const lemmaScript = directionForText(lemma);
  const lemmaDir = lemmaScript === "rtl" ? "rtl" : "ltr";
  const morphChain = decoded
    ? decoded.morphemes.filter((m) => !m.pronoun).map(morphemeText).filter(Boolean).join("  +  ")
    : "";

  return (
    <Box sx={{ fontSize: 14, maxWidth: 340, lineHeight: 1.5, p: 0.25 }}>
      <Box sx={{ textAlign: "center", mb: 0.75 }}>
        <Box
          dir={lemmaDir}
          sx={{
            fontFamily: '"Times New Roman","SBL Hebrew",serif',
            fontSize: 26,
            lineHeight: 1.1,
            mb: 0.5,
            unicodeBidi: "isolate",
          }}
        >
          {lemma}
        </Box>
        <Box
          sx={{
            display: "inline-flex",
            alignItems: "center",
            gap: 0.75,
            fontSize: 13,
          }}
        >
          {source.strong && (
            <Box
              component="span"
              sx={{
                fontFamily: "monospace",
                px: 0.75,
                py: 0.125,
                borderRadius: 0.75,
                bgcolor: "rgba(102, 188, 231, 0.22)",
                color: "#a8dcf5",
                fontWeight: 600,
                letterSpacing: 0.25,
              }}
            >
              {source.strong}
            </Box>
          )}
          <Box component="span" sx={{ opacity: 0.7 }}>{pos}</Box>
        </Box>
      </Box>

      {lex?.gloss && (
        <Box
          sx={{
            textAlign: "center",
            fontWeight: 700,
            fontSize: 16,
            color: "#a8dcf5",
            mb: 0.5,
          }}
        >
          {lex.gloss}
        </Box>
      )}

      {decoded && (morphChain || decoded.pronounSuffix) && (
        <>
          <Divider sx={{ my: 0.75, borderColor: "rgba(255,255,255,0.18)" }} />
          <Box sx={{ mb: decoded.pronounSuffix ? 0.5 : 0 }}>
            <Box
              component="span"
              sx={{
                fontWeight: 700,
                fontSize: 12,
                textTransform: "uppercase",
                letterSpacing: 0.6,
                opacity: 0.65,
                mr: 0.75,
              }}
            >
              Grammar
            </Box>
            {morphChain && <Box component="span" sx={{ opacity: 0.92 }}>{morphChain}</Box>}
          </Box>
          {decoded.pronounSuffix && (
            <Box sx={{ fontSize: 13, opacity: 0.92 }}>
              <Box component="span" sx={{ opacity: 0.7 }}>+ attached pronoun </Box>
              <Box component="span" sx={{ color: "#a8dcf5", fontWeight: 700 }}>
                “{decoded.pronounSuffix.gloss}”
              </Box>
              <Box component="span" sx={{ opacity: 0.7 }}> · {decoded.pronounSuffix.parse}</Box>
            </Box>
          )}
        </>
      )}

      {sections.length > 0 && (
        <>
          <Divider sx={{ my: 0.75, borderColor: "rgba(255,255,255,0.18)" }} />
          {sections.map((s, i) => (
            <Box key={i} sx={{ mb: 0.5, "&:last-of-type": { mb: 0 } }}>
              {s.label && (
                <Box
                  component="span"
                  sx={{
                    fontWeight: 700,
                    fontSize: 12,
                    textTransform: "uppercase",
                    letterSpacing: 0.6,
                    opacity: 0.65,
                    mr: 0.75,
                  }}
                >
                  {s.label}
                </Box>
              )}
              <Box component="span" sx={{ opacity: 0.92 }}>{s.body}</Box>
            </Box>
          ))}
        </>
      )}

      {!hasEntry && (
        <Box sx={{ mt: 0.5, opacity: 0.55, fontStyle: "italic", textAlign: "center" }}>
          no lexicon entry — stub in source resource
        </Box>
      )}

      {twHint && (
        <>
          <Divider sx={{ my: 0.75, borderColor: "rgba(255,255,255,0.18)" }} />
          <Box sx={{ fontSize: 13 }}>
            <Box
              component="span"
              sx={{
                fontWeight: 700,
                fontSize: 12,
                textTransform: "uppercase",
                letterSpacing: 0.6,
                opacity: 0.65,
                mr: 0.75,
              }}
            >
              tW
            </Box>
            <Box component="span" sx={{ opacity: 0.92 }}>{twHint}</Box>
          </Box>
        </>
      )}

      {pinHint && <PinHint />}
    </Box>
  );
}
