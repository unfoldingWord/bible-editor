// Convert a user's click-to-select Hebrew/Greek word set into the TN
// quote format used by row.quote + row.occurrence. Tokens get sorted into
// document order, runs of consecutive document positions become a single
// space-joined sub-quote, and disjoint runs are joined with " & " — the
// same gap marker findSourceHighlights / findTargetHighlights consume.
//
// Occurrence is best-effort: we walk the verse looking for the same
// gap-separated pattern and report 1-based index of the FIRST run start
// that matches the user's selection range. For unambiguous selections
// (the picked tokens are the only instance in the verse), the result is
// always 1, matching how new TNs are typically written.

import type { HighlightKey, WordToken, SourceWordToken } from "./highlight";
import {
  matchNorm,
  matchSourceTokens,
  collectBareWords,
  collectSourceWords,
  surfaceTotalsFromTokens,
  pinSourceOccurrences,
} from "./highlight.ts";
import { isCharacterWrapper } from "./usfm.ts";

// Build a HighlightKey from a Hebrew/Greek string + 1-based occurrence.
// All callers (picker + buildQuoteFromSelection + collectTargetTokens)
// MUST go through this — UHB \w text is stored in legacy combining-mark
// order while UST/ULT zaln x-content is NFC, so a raw `${text}|${occ}`
// comparison loses the join. Use matchNorm (NFC + word-joiner U+2060 /
// U+200D stripping) — the SAME fold the highlighter joins by in
// matchSourceTokens / matchGroupsAt. nfc() alone left the joiner in, so a
// UHB token carrying a U+2060 (הָ⁠אֶבֶן) and an AI-generated x-content that
// omitted it minted two different keys: clicking the English chip toggled a
// phantom key the UHB row could never match, and the quote never built. One
// fold must govern every quote/selection equality.
export function tokenKey(text: string, occurrence: number): HighlightKey {
  return `${matchNorm(text)}|${occurrence}`;
}

// A source word plus the selection key the picker toggles it by. The walk
// itself lives in highlight.ts (collectSourceWords) — the ONE source-word
// walker; this only decorates its result with `key`.
//
// `occurrence` is collectSourceWords' COUNTED `surfaceOccurrence`, never the
// node's own `x-occurrence` attribute: imported UHB/UGNT `\w` tokens carry no
// x-occurrence at all (hbo_uhb master has none), so the attribute reads 1 for
// every token — even the 2nd instance of a repeated surface. DAN 6:3 has כָּל
// twice: the first is כָּ⁠ל (with U+2060 WORD JOINER), the second is bare כָּל,
// and matchNorm folds the joiner away so both collapse to the same string.
// Reading the (always-1) attribute keyed both tokens as `כָּל|1`, so selecting
// the first also selected the second — a click produced the phantom quote
// "כָּ⁠ל־קֳבֵ֗ל דִּ֣י & כָּל".
interface UhbWord extends SourceWordToken {
  key: HighlightKey; // matchNorm-normalized lookup key (see tokenKey)
}

function uhbWords(verseObjects: unknown[]): UhbWord[] {
  return collectSourceWords(verseObjects).map((w) => ({
    ...w,
    occurrence: w.surfaceOccurrence,
    key: tokenKey(w.text, w.surfaceOccurrence),
  }));
}

export interface BuiltQuote {
  quote: string;
  occurrence: number;
}

// The Quote field's translate button result. `occurrence` is absent when the
// quote came from the English-order fallback lookup, which doesn't know which
// instance it is; the row then keeps its own occurrence.
export interface TranslatedQuote {
  quote: string;
  occurrence?: number;
}

// Reverse of buildQuoteFromSelection: resolve a stored quote + occurrence
// against the UHB/UGNT verse and return the picker selection keys (tokenKey
// format) for the matched source words. Used to PRE-SEED the picker when
// "build from source" opens on a note that already carries a quote — the
// translator keeps the existing words selected and just adds more, rather
// than starting from scratch. Returns an empty set when the quote doesn't
// resolve in this verse (e.g. it was typed by hand as English support text
// and never converted to source), so the picker simply starts fresh.
//
// Keys go through tokenKey (matchNorm) so they match what
// buildQuoteFromSelection / uhbWords look up — matchSourceTokens
// returns the same per-word (text, occurrence) the builder keys by.
//
// Key by `surfaceOccurrence` (matchSourceTokens' COUNTED value), not
// `occurrence` (the node's own, always-1, x-occurrence attribute) — same
// reasoning as uhbWords above. Using the raw attribute would key
// DAN 6:3's two כָּל tokens identically and pre-select both when the picker
// opens on a quote resolving to only the first.
export function selectionFromQuote(
  verseObjects: unknown[] | undefined | null,
  quote: string | null | undefined,
  occurrence: number | null | undefined,
): Set<HighlightKey> {
  const out = new Set<HighlightKey>();
  if (!Array.isArray(verseObjects) || !quote) return out;
  for (const t of matchSourceTokens(verseObjects, quote, occurrence ?? 1)) {
    out.add(tokenKey(t.text, t.surfaceOccurrence ?? t.occurrence));
  }
  return out;
}

const VERSE_KEY_SEP = "\u001f";

export function verseScopedKey(verse: number, key: HighlightKey): HighlightKey {
  return `${verse}${VERSE_KEY_SEP}${key}`;
}

export function parseVerseScopedKey(
  scoped: HighlightKey,
): { verse: number; key: HighlightKey } | null {
  const i = scoped.indexOf(VERSE_KEY_SEP);
  if (i <= 0) return null;
  const verse = parseInt(scoped.slice(0, i), 10);
  if (!Number.isFinite(verse)) return null;
  return { verse, key: scoped.slice(i + VERSE_KEY_SEP.length) };
}

export interface QuoteBuildSegment {
  verse: number;
  uhb: unknown[] | null;
  ult: unknown[] | null;
  ust: unknown[] | null;
  // "chapter:verse" of `uhb`, set when the ULT or UST row here is a bridge,
  // so x-ref'd milestones of the bridge's other verses stay out of this
  // block's chips (collectTargetTokens, #1414).
  sourceRef?: string;
}

function quoteGroupStrings(quote: string): string[] {
  if (!quote) return [];
  return quote
    .split(/[&…]+|\.{3}/g)
    .map((segment) =>
      segment
        .split(/[\s־]+/)
        .map((w) => w.trim())
        .filter((w) => w.length > 0)
        .join(" "),
    )
    .filter((g) => g.length > 0);
}

export function selectionFromSegments(
  segments: QuoteBuildSegment[],
  quote: string | null | undefined,
  occurrence: number | null | undefined,
): Set<HighlightKey> {
  const out = new Set<HighlightKey>();
  if (!quote || segments.length === 0) return out;
  let remaining = quoteGroupStrings(quote);
  if (remaining.length === 0) return out;
  let firstContrib = true;
  for (const seg of segments) {
    if (remaining.length === 0) break;
    if (!Array.isArray(seg.uhb)) continue;
    let matched = false;
    for (let n = remaining.length; n >= 1; n--) {
      const subQuote = remaining.slice(0, n).join(" & ");
      const occ = firstContrib ? (occurrence ?? 1) : 1;
      const local = selectionFromQuote(seg.uhb, subQuote, occ);
      if (local.size === 0) continue;
      for (const k of local) out.add(verseScopedKey(seg.verse, k));
      remaining = remaining.slice(n);
      firstContrib = false;
      matched = true;
      break;
    }
    if (!matched) continue;
  }
  return out;
}

// Door43's Occurrence column describes the leading phrase.
export function buildQuoteFromSegments(
  segments: QuoteBuildSegment[],
  selectedKeys: Set<HighlightKey>,
): BuiltQuote | null {
  if (segments.length === 0 || selectedKeys.size === 0) return null;
  const parts: BuiltQuote[] = [];
  for (const seg of segments) {
    if (!Array.isArray(seg.uhb)) continue;
    const local = new Set<HighlightKey>();
    for (const scoped of selectedKeys) {
      const parsed = parseVerseScopedKey(scoped);
      if (parsed && parsed.verse === seg.verse) local.add(parsed.key);
    }
    if (local.size === 0) continue;
    const built = buildQuoteFromSelection(seg.uhb, local);
    if (built) parts.push(built);
  }
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0];
  return {
    quote: parts.map((p) => p.quote).join(" & "),
    occurrence: parts[0].occurrence,
  };
}

// Separator to place after `w` when rejoining it with the next word in the
// same run. A maqqef in the trailing text wins (joined Hebrew word); anything
// else is a plain space.
function separatorAfter(w: UhbWord): string {
  return w.trailing.includes("־") ? "־" : " ";
}

export function buildQuoteFromSelection(
  verseObjects: unknown[] | undefined | null,
  selectedKeys: Set<HighlightKey>,
): BuiltQuote | null {
  if (!Array.isArray(verseObjects) || selectedKeys.size === 0) return null;
  const all = uhbWords(verseObjects);
  const selected = all.filter((w) => selectedKeys.has(w.key));
  if (selected.length === 0) return null;

  // selected is already in document order — collectSourceWords walks in order
  // and selected preserves that. Group runs of consecutive positions.
  const groups: UhbWord[][] = [];
  let current: UhbWord[] = [selected[0]];
  for (let i = 1; i < selected.length; i++) {
    if (selected[i].position === selected[i - 1].position + 1) {
      current.push(selected[i]);
    } else {
      groups.push(current);
      current = [selected[i]];
    }
  }
  if (current.length > 0) groups.push(current);

  // Join each consecutive run with the original inter-word separator so a
  // maqqef-joined pair (כָל־הַגֹּנֵב) round-trips with its maqqef. Any other
  // separator (a normal space, cantillation gaps) collapses to a single
  // space — the highlight matcher splits on /[\s־]+/ either way.
  const quote = groups
    .map((g) =>
      g
        .map((w, i) => (i === 0 ? w.text : separatorAfter(g[i - 1]) + w.text))
        .join(""),
    )
    .join(" & ");

  // Occurrence — count how many positions in `all` start a matching
  // pattern. A pattern matches when scanning forward from `start`: for
  // each group, find a sub-position whose text equals the group's
  // sequence; subsequent groups can start anywhere after the previous
  // group ends (the `&` gap). 1-based; the first match is the selection.
  const matches: number[] = [];
  for (let start = 0; start < all.length; start++) {
    if (matchGroupsAt(start, groups, all)) matches.push(start);
  }
  // Which match starts at our first selected position?
  const firstSelectedPos = selected[0].position;
  const occurrence = Math.max(1, matches.indexOf(firstSelectedPos) + 1);
  return { quote, occurrence };
}

// One source ancestor: the content + occurrence from a \zaln-s milestone.
// The picker turns a click on a target word into a set of these so the
// existing UHB-keyed selection (used by buildQuoteFromSelection) can be
// fed without translating between formats. The `key` field is the
// matchNorm-normalized selection key — always compare keys, never raw
// content, since UHB \w text and zaln x-content can drift in combining-mark
// order AND in word-joiner presence.
export interface SourceAncestor {
  content: string;     // raw, for display in tooltips
  occurrence: number;
  key: HighlightKey;   // matchNorm-normalized, for selection set lookups
  // The milestone's x-ref ("9:12") inside a bridged target row, when tCore
  // named the source verse. Absent on ordinary rows and older bridges (#1432).
  ref?: string;
}

// Per-token shape returned by collectTargetTokens. Outer-to-inner ancestor
// chain — same direction findSourceForTargetText emits, so the picker can
// preserve the convention.
export interface TargetToken {
  text: string;
  occurrence: number;
  position: number;
  sources: SourceAncestor[];
  // Set when the word sits under a milestone whose x-ref names another verse
  // of a bridged row (only when a sourceRef was given). Its sources are left
  // out above; this lets an English lookup tell it from an unaligned word.
  otherVerse?: true;
}

// One \zaln-s milestone, as visited by the single walk below. `occurrence` is
// filled in AFTER the walk, once every milestone's content is known (pinning
// needs the whole list up front before it can decide any one of them). Tokens
// hold these by REFERENCE, which is what makes the pin/token association
// structurally correct: there is one walk, one array, and no index to keep in
// sync. A previous version derived the content list in a separate pre-pass and
// matched pins back by position, relying on a comment telling future editors to
// keep two walks byte-identical — exactly the coupling that let PR #389's fix
// land in one walker and miss another.
interface MilestoneRecord {
  content: string;
  clamped: number;
  occurrence: number;
  ref?: string;
}

// Walk a ULT/UST verseObjects tree. For each \w token, capture its
// enclosing \zaln-s ancestor chain (outer first) as SourceAncestor[].
// Mirrors findSourceForTargetText's stack-based walk but emits per-token
// records instead of merging into one string. Used by the picker so a
// click on "first" inside zaln(בַחֹדֶשׁ) > zaln(הָרִאשׁוֹן) > w(first)
// can toggle both Hebrew words at their correct occurrence indices.
//
// `sourceVerseObjects` (optional — the UHB/UGNT verse) enables the same two
// corrections highlight.ts's collectMilestoneRuns (Pass 3) applies, in the
// same precedence order (pin, then appears-once collapse, then clamp):
//
//   - Pinning: DAN 6:3 has כָּל twice (כָּ⁠ל with U+2060 WORD JOINER, then
//     bare כָּל), both milestones legitimately stamped
//     occurrence="1"/occurrences="1" before matchNorm folds the joiner away,
//     so without pinning both would key identically and clicking the FIRST
//     chip ("all") would select the SECOND (bare כָּל)'s Hebrew token too.
//     Reuses highlight.ts's pinSourceOccurrences rather than reimplementing
//     the decision — see that function for the full pin-eligibility rules
//     (split glosses are deliberately excluded).
//   - Appears-once collapse: ZEC 11:16-class verses where the source holds a
//     word exactly once but the GL stamps two milestones for it (e.g.
//     occurrence="1"/occurrences="2" and "2"/"2" — both occurrence AND
//     occurrences inflated). The highlighter merges these into one run keyed
//     `word|1`; without the same collapse here, the picker mints `word|2` for
//     the second, which no source token can ever own, so clicking it selects
//     nothing and the picker visibly disagrees with the highlight it sits
//     beside.
export function collectTargetTokens(
  verseObjects: unknown[] | undefined | null,
  sourceVerseObjects?: unknown[] | undefined | null,
  // The single source verse `sourceVerseObjects` is ("9:12"), when a bridged
  // target row is shown against one of its verses (the picker's verse blocks).
  // A milestone whose x-ref names another verse aligns that verse's word,
  // counted within it, so it contributes no source here: otherwise אֶת 1/1
  // x-ref 9:11 and אֶת 1/1 x-ref 9:12 share one key and each verse block maps
  // both copies' English to its own אֶת (#1414). Mirrors highlight.ts.
  sourceRef?: string,
): TargetToken[] {
  if (!Array.isArray(verseObjects)) return [];
  const sourceTokens: WordToken[] =
    Array.isArray(sourceVerseObjects) && sourceVerseObjects.length > 0
      ? collectBareWords(sourceVerseObjects)
      : [];
  const sourceTotals: Map<string, number> | null =
    sourceTokens.length > 0 ? surfaceTotalsFromTokens(sourceTokens) : null;

  // ONE walk. It collects the milestone records and the tokens together, with
  // each token holding its ancestor milestones by reference, so no index has to
  // be kept aligned between two traversals.
  const milestones: MilestoneRecord[] = [];
  const raw: {
    text: string;
    occurrence: number;
    position: number;
    ancestors: MilestoneRecord[];
    otherVerse: boolean;
  }[] = [];
  function walk(nodes: unknown[], stack: MilestoneRecord[], otherVerse = false) {
    for (const node of nodes ?? []) {
      const o = node as Record<string, unknown> | null;
      if (!o) continue;
      if (o["type"] === "milestone" && o["tag"] === "zaln") {
        const ref = typeof o["ref"] === "string" && o["ref"] !== "" ? o["ref"] : undefined;
        // Another verse's milestone gets an empty record: no selection key, no
        // pin, and pin indices still line up.
        const other = sourceRef !== undefined && ref !== undefined && ref !== sourceRef;
        const content = other ? "" : String(o["content"] ?? "");
        // Clamp occurrence into [1, occurrences]. A split-gloss continuation —
        // one source token whose target words are NON-CONTIGUOUS — is stamped
        // occurrence="2" while occurrences stays "1", which is impossible ("the
        // 2nd of 1"). Real case: ZEC 6:2 בַּ⁠מֶּרְכָּבָה → "In the" … (interrupted
        // by "first") … "chariot", where "chariot" sits under the occurrence="2"
        // milestone. Left raw, its source key (…|2) names a phantom the single
        // UHB token (…|1) can never match, so the picker neither selects nor
        // highlights "chariot" with its "In the" siblings. No-op on well-formed
        // data. Mirrors effectiveOccurrence in alignment.ts and the split-run
        // merge in highlight.ts.
        const rawOcc = parseInt(String(o["occurrence"] ?? "1"), 10) || 1;
        const total = parseInt(String(o["occurrences"] ?? "1"), 10) || 1;
        const clamped = Math.min(Math.max(rawOcc, 1), Math.max(total, 1));
        // `occurrence` is a placeholder until the resolve pass below.
        const record: MilestoneRecord = { content, clamped, occurrence: clamped };
        if (ref !== undefined) record.ref = ref;
        milestones.push(record);
        // Skip ancestors with no content — defensive: a malformed milestone
        // without x-content would otherwise insert empty selection keys. It
        // still gets a record, so pin indices continue to line up.
        walk((o["children"] as unknown[] | undefined) ?? [], content ? [...stack, record] : stack, otherVerse || other);
      } else if (o["type"] === "section" && o["tag"] === "d") {
        // \d (Psalm superscription) is type:"section" but its content IS
        // alignable verse body — descend, carrying the current ancestor
        // stack unchanged (it contributes no source of its own). Mirrors
        // collectMilestoneRuns / collectSourceWords.
        walk((o["children"] as unknown[] | undefined) ?? [], stack, otherVerse);
      } else if (isCharacterWrapper(o)) {
        // \qs (Selah) is a character-style wrapper — usfm-js gives it
        // type:"quote", not type:"word"/"milestone", so without this branch
        // the walk simply skipped it (and everything nested inside), making
        // the aligned qs -> zaln -> w Selah shape invisible to the picker
        // even though the highlighter renders it. Descend with the stack
        // unchanged, exactly like the \d branch above — the wrapper itself
        // contributes no source ancestry, only its children do. A same-line
        // `\qs Selah\qs*` with no children (unaligned, text parked on the
        // node itself) has nothing to descend into and is correctly a no-op
        // here, same as it always was.
        walk((o["children"] as unknown[] | undefined) ?? [], stack, otherVerse);
      } else if (o["type"] === "word" && o["tag"] === "w") {
        raw.push({
          text: String(o["text"] ?? ""),
          occurrence: parseInt(String(o["occurrence"] ?? "1"), 10) || 1,
          position: raw.length,
          ancestors: stack.slice(),
          otherVerse,
        });
      }
    }
  }
  walk(verseObjects, []);

  // Resolve each milestone's true occurrence, in precedence order: pin, then
  // appears-once collapse, then the clamp already computed during the walk.
  const pins: Map<number, number> = sourceTotals
    ? pinSourceOccurrences(
        milestones.map((m) => m.content),
        sourceTotals,
        sourceTokens,
      )
    : new Map();
  milestones.forEach((m, idx) => {
    const pinned = pins.get(idx);
    if (pinned !== undefined) {
      m.occurrence = pinned;
      return;
    }
    // Appears-once collapse — same expression as collectMilestoneRuns' Pass 3
    // in highlight.ts: when the source holds this surface exactly once, every
    // milestone for it must mean that one token regardless of what
    // occurrence/occurrences it was (mis)stamped with (ZEC 11:16-class: source
    // ובשר once, UST stamps 1/2 AND 2/2). When the source holds it 2+ times, an
    // over-claiming milestone is genuinely ambiguous, so it falls through to
    // the [1, occurrences] clamp.
    const trueTotal = m.content ? sourceTotals?.get(matchNorm(m.content)) : undefined;
    m.occurrence = trueTotal === 1 ? 1 : m.clamped;
  });

  return raw.map((t) => ({
    text: t.text,
    occurrence: t.occurrence,
    position: t.position,
    sources: t.ancestors.map((m) => ({
      content: m.content,
      occurrence: m.occurrence,
      key: tokenKey(m.content, m.occurrence),
      ...(m.ref !== undefined ? { ref: m.ref } : {}),
    })),
    ...(t.otherVerse ? { otherVerse: true as const } : {}),
  }));
}

// English → source quote for the Quote field's translate button. The user
// pastes ULT English; we find the longest run of those words in the ULT verse
// (same matching as findSourceForTargetText), collect the source words they
// are aligned to, and build the quote exactly as the quote picker does:
// SOURCE order, the source's own bytes, maqqef kept, " & " at each gap.
//
// findSourceForTargetText alone returns the source words in ENGLISH order and
// drops a repeated word's second occurrence, so wherever the ULT reorders the
// Hebrew ("Yahweh was angry" for קָצַף יְהוָה) the result failed the lint
// "Quote words are not in source order".
//
// Returns the quote with its occurrence in the source verse (so a phrase the
// verse holds twice points at the instance the English is aligned to), or
// null when nothing matches, or when the matched alignment can't be mapped
// onto `sourceVerseObjects` word for word (a source key with no source token);
// the caller then falls back to the old lookup rather than silently dropping a
// word. Callers must not pass a bridged target row unscoped (no
// sourceRef): its other verses' English would be built against this one
// source verse's same-spelled words.
export function sourceQuoteForTargetText(
  verseObjects: unknown[] | undefined | null,
  englishText: string,
  sourceVerseObjects: unknown[] | undefined | null,
  sourceRef?: string,
): BuiltQuote | null {
  if (!Array.isArray(verseObjects) || !Array.isArray(sourceVerseObjects)) return null;
  const wanted = englishText
    // Same normalisation as findSourceForTargetText: USFM markers pasted
    // from the ULT, then punctuation, are not words.
    .replace(/\\[a-z]+\d*\*?/gi, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (wanted.length === 0) return null;
  const norm = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  // Punctuation-only tokens are not words; another verse's word keeps its slot
  // with a norm no wanted word can equal, so it breaks a run (#1426).
  const targets = collectTargetTokens(verseObjects, sourceVerseObjects, sourceRef)
    .filter((t) => norm(t.text).length > 0)
    .map((t) => ({ norm: t.otherVerse ? "" : norm(t.text), sources: t.sources }));

  let bestStart = -1;
  let bestLen = 0;
  for (let ti = 0; ti < targets.length; ti++) {
    for (let wi = 0; wi < wanted.length; wi++) {
      let len = 0;
      while (
        ti + len < targets.length &&
        wi + len < wanted.length &&
        targets[ti + len].norm === wanted[wi + len]
      ) {
        len++;
      }
      if (len > bestLen) {
        bestLen = len;
        bestStart = ti;
      }
    }
  }
  if (bestStart < 0) return null;

  const keys = new Set<HighlightKey>();
  for (let i = bestStart; i < bestStart + bestLen; i++) {
    for (const s of targets[i].sources) keys.add(s.key);
  }
  if (keys.size === 0) return null;
  const present = new Set(uhbWords(sourceVerseObjects).map((w) => w.key));
  for (const key of keys) if (!present.has(key)) return null;
  return buildQuoteFromSelection(sourceVerseObjects, keys);
}

function matchGroupsAt(
  start: number,
  groups: UhbWord[][],
  all: UhbWord[],
): boolean {
  // Compare via matchNorm (NFC + joiner stripping) so the occurrence this
  // builder stamps counts the same matches the highlighter's
  // matchSourceTokens will find — legacy-vs-NFC drift AND word-joiner
  // presence both tolerated, keeping built quotes round-tripping.
  const norm = (w: UhbWord) => matchNorm(w.text);
  let pos = start;
  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    if (gi === 0) {
      if (pos + group.length > all.length) return false;
      for (let wi = 0; wi < group.length; wi++) {
        if (norm(all[pos + wi]) !== norm(group[wi])) return false;
      }
      pos = pos + group.length;
    } else {
      let found = -1;
      for (let s = pos; s + group.length <= all.length; s++) {
        let ok = true;
        for (let wi = 0; wi < group.length; wi++) {
          if (norm(all[s + wi]) !== norm(group[wi])) {
            ok = false;
            break;
          }
        }
        if (ok) {
          found = s;
          break;
        }
      }
      if (found < 0) return false;
      pos = found + group.length;
    }
  }
  return true;
}
