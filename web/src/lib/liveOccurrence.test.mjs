// The occurrence a note card's quote box stands for (#1556). Run from web/:
//   node --experimental-strip-types --no-warnings src/lib/liveOccurrence.test.mjs
//
// Shared by the card's live highlight (liveQuoteOf) and the AI request
// (buildAiLive), so AI Suggest picks the same copy's English the highlight
// paints, even while the edit pin is held behind the cached row.

import { liveOccurrence } from "./liveOccurrence.ts";

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}

assert(liveOccurrence(null, "LORD", 1) === undefined, "no translate pick: undefined, so the cached row's occurrence stands");
assert(liveOccurrence({ quote: "LORD", occurrence: 2 }, "LORD", 1) === 2, "pick for the box's quote: the pick's occurrence");
assert(liveOccurrence({ quote: "LORD", occurrence: 2 }, "Yahweh", 1) === 1, "box holds another quote: the saved occurrence");
assert(liveOccurrence({ quote: "LORD", occurrence: 2 }, "Yahweh", null) === null, "saved occurrence null stays null, not undefined");

if (failed) {
  console.error(`\n${failed} failure(s)`);
  process.exit(1);
}
console.log("\nall liveOccurrence tests passed");
