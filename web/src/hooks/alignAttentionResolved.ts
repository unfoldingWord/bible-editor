// Sticky "already fixed" keys for the alignment-attention badge
// (AlignAttentionIndicator). Shell can only re-check flagged refs in the
// chapter it has loaded, so a key it found fixed must survive moving to
// another chapter of the same book; otherwise the badge re-names a verse the
// translator just re-aligned as soon as they leave its chapter (EZK 33:21,
// Dec 2026). `evaluated` holds this chapter's verdicts, key -> fixed: a fixed
// key is added, and a key re-checked as broken again is removed.
export function mergeResolvedKeys(
  prev: ReadonlySet<string>,
  evaluated: ReadonlyMap<string, boolean>,
): Set<string> {
  const next = new Set(prev);
  for (const [key, fixed] of evaluated) {
    if (fixed) next.add(key);
    else next.delete(key);
  }
  return next;
}
