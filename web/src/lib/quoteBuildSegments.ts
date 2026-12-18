// The verses a quote-picker session shows: UHB (or UGNT) + ULT + UST
// verseObjects for every verse a note or word link covers. Shared by the main
// editor (Shell) and the note review screen.

import type { VerseDto } from "../sync/api";
import type { QuoteBuildSegment } from "./quoteBuilder";
import { isRangeRow, noteCoveredVerses } from "./verseRange";

// Bundle UHB(/UGNT) + ULT + UST verseObjects for every verse a quote-build
// target covers.
export function quoteBuildSegmentsForRow(
  row: { verse: number; ref_raw?: string | null },
  kind: "tn" | "twl",
  verseIndexByVersion: Record<string, Record<number, VerseDto>>,
): QuoteBuildSegment[] {
  const verses = kind === "tn" ? noteCoveredVerses(row) : [row.verse];
  const grab = (bv: string, verse: number): unknown[] | null => {
    const dto = verseIndexByVersion[bv]?.[verse];
    const vo = (dto?.content as { verseObjects?: unknown[] } | null)?.verseObjects;
    return Array.isArray(vo) ? vo : null;
  };
  return verses.map((verse) => {
    const seg: QuoteBuildSegment = {
      verse,
      uhb: grab("UHB", verse) ?? grab("UGNT", verse),
      ult: grab("ULT", verse),
      ust: grab("UST", verse),
    };
    // A bridged ULT/UST row shows against this one verse's source: name it,
    // as tCore's x-ref spells it, so the bridge's other verses stay out (#1414).
    const src = verseIndexByVersion["UHB"]?.[verse] ?? verseIndexByVersion["UGNT"]?.[verse];
    const bridged = ["ULT", "UST"].some((bv) => {
      const dto = verseIndexByVersion[bv]?.[verse];
      return !!dto && isRangeRow(dto);
    });
    if (src && bridged) seg.sourceRef = `${src.chapter}:${verse}`;
    return seg;
  });
}
