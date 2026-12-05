// Read-time re-check for the sticky "alignment needs attention" badge
// (alignmentAttention.ts). alignment_attention is a snapshot the nightly
// export writes; a translator who re-aligns a flagged word fixes it in D1
// minutes later, but the row stays until the next export. Without this
// re-check the badge kept naming the fixed verse on every chapter except
// the one holding it (EZK 33:21, Dec 2026). Filter only: the table is the
// export's evidence and is never edited here.

import { collectAlignmentWords } from "./alignmentDelta.ts";

// True when the verse still has at least one of `lostWords` as a bare \w (no
// \zaln above it), i.e. the flag still stands. `lost_words` carries no
// occurrence numbers, so ANY bare occurrence of a lost word keeps the flag.
// A lost word that no longer appears in the verse at all was edited out, and
// counts as resolved unless the verse still has some bare word. Anything we cannot measure keeps the flag: a missing
// verse row, unparseable content, a verse with no words, or an empty
// lost-word list (an absent measurement must never erase evidence).
export function lostWordsStillBare(contentJson: string | null | undefined, lostWords: string[]): boolean {
  if (lostWords.length === 0 || typeof contentJson !== "string") return true;
  let content: unknown;
  try {
    content = JSON.parse(contentJson);
  } catch {
    return true;
  }
  const words = collectAlignmentWords(content);
  if (words.length === 0) return true;
  const bare = new Set(words.filter((w) => w.sourceKey === null).map((w) => w.text));
  const lost = lostWords.map((lw) => String(lw).normalize("NFC"));
  if (lost.some((lw) => bare.has(lw))) return true;
  // A lost word edited out of the verse may have been replaced by a word that
  // is itself unaligned ("came" -> bare "arrived"), so it counts as resolved
  // only when the verse has no bare word left at all.
  const present = new Set(words.map((w) => w.text));
  if (lost.some((lw) => !present.has(lw))) return bare.size > 0;
  return false;
}
