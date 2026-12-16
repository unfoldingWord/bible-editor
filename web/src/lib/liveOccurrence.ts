// The occurrence a note card's quote box stands for (#1475, #1556). A
// translate pick only holds for the quote it was computed for: once the box
// holds anything else, the saved occurrence applies, matching what Save will
// send. With no pick, undefined: the cached row's occurrence stands.
export function liveOccurrence(
  pick: { quote: string; occurrence: number } | null,
  quote: string,
  savedOccurrence: number | null,
): number | null | undefined {
  if (!pick) return undefined;
  return pick.quote === quote ? pick.occurrence : savedOccurrence;
}
