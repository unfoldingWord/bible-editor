// Which verse drafts hold text typed before #1599, when the editor still showed
// an acrostic heading's letter ("... of the peoples. AYIN \q1"). Only their save
// drops the letter (dropTypedHeadingLetter in lib/usfm.ts); in any newer draft it
// is text the translator typed.
//
// The new code stamps every verse draft it writes. A stored draft without the
// stamp came from the old code (or a tab still running it). Typing on top of one
// keeps the letter in the text, so its drafts stay unstamped until the draft is
// gone. Kept apart from drafts.ts, which needs a browser database, for the tests.
interface DraftLike {
  meta: { kind: string };
  headingsOut?: true;
}

export function createOldDraftText(typedHere: (key: string) => boolean) {
  const old = new Set<string>();
  return {
    // Every read of the store passes here, and every delete of a saved draft;
    // `undefined` is a key with no draft. When unsure the draft counts as new,
    // so typed text is left alone: a stamped record always clears the mark, and
    // an old one read after typing began without it does not set it.
    seen(key: string, rec: DraftLike | undefined): void {
      if (rec?.headingsOut) old.delete(key);
      else if (typedHere(key)) return;
      else if (rec?.meta.kind === "verse") old.add(key);
      else old.delete(key);
    },
    // The stamp for a draft this tab writes now.
    stamp(key: string, kind: string): { headingsOut?: true } {
      return kind === "verse" && !old.has(key) ? { headingsOut: true } : {};
    },
    // The user threw the draft away: what is typed next starts from the verse.
    drop(key: string): void {
      old.delete(key);
    },
    has(key: string): boolean {
      return old.has(key);
    },
  };
}
