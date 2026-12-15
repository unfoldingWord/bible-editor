// #1540: a translation note (tn) card compares its fields against a pin, the
// same way tq/twl rows do (rowEditPin.ts, #1115). This file only shapes a tn
// row into that pin: the server's raw TSV values (sent as the conflict
// baseline) and their display form (what the card's inputs hold). The rebase
// rules themselves are rowEditPin.ts's, unchanged.
//
// Pure (no React, no IndexedDB) so it is unit-tested in tnEditPin.test.mjs.

import type { RowPin } from "./rowEditPin";

export const TN_PIN_KEYS = ["quote", "note", "support_reference", "occurrence"] as const;

// The server values a tn card pins to, at one version.
export interface TnPinRaw {
  quote: string | null;
  note: string | null;
  support_reference: string | null;
  occurrence: number | null;
  version: number;
}

export type TnShown = {
  quote: string;
  note: string;
  support_reference: string | null;
  occurrence: number;
};

// TSV stores newlines as a literal "\n"; the card's textareas hold real ones.
export function tsvToDisplay(s: string | null): string {
  return (s ?? "").replace(/\\n/g, "\n");
}

export function tnRawOf(row: TnPinRaw): TnPinRaw {
  return {
    quote: row.quote,
    note: row.note,
    support_reference: row.support_reference,
    occurrence: row.occurrence,
    version: row.version,
  };
}

// An absent occurrence means 1 on both sides, or a null pin against a local 1
// would read as kept typing and hold the pin forever.
export function tnPinOf(raw: TnPinRaw): RowPin<TnShown> {
  return {
    version: raw.version,
    shown: {
      quote: tsvToDisplay(raw.quote),
      note: tsvToDisplay(raw.note),
      support_reference: raw.support_reference,
      occurrence: raw.occurrence ?? 1,
    },
    raw: {
      quote: raw.quote,
      note: raw.note,
      support_reference: raw.support_reference,
      occurrence: raw.occurrence,
    },
  };
}

// The card's local fields in pin shape. `pickedOccurrence` is null when no
// translate pick applies, which means "the pin's own occurrence".
export function tnLocalOf(
  local: { quote: string; note: string; supportRef: string | null; pickedOccurrence: number | null },
  pin: RowPin<TnShown>,
): TnShown {
  return {
    quote: local.quote,
    note: local.note,
    support_reference: local.supportRef,
    occurrence: local.pickedOccurrence ?? pin.shown.occurrence,
  };
}
