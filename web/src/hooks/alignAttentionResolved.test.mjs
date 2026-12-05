import { mergeResolvedKeys } from "./alignAttentionResolved.ts";

let failed = 0;
function assert(ok, msg) {
  if (!ok) {
    failed++;
    console.error("FAIL:", msg);
  }
}

{
  console.log("[alignAttentionResolved] a key fixed in chapter 33 survives a move to chapter 34");
  const onCh33 = mergeResolvedKeys(new Set(), new Map([["ult:33:21", true]]));
  // Chapter 34 has no flagged refs, so nothing is evaluated there.
  const onCh34 = mergeResolvedKeys(onCh33, new Map());
  assert(onCh34.has("ult:33:21"), "33:21 stays resolved on chapter 34");
}
{
  console.log("[alignAttentionResolved] a key re-checked as broken again is removed");
  const next = mergeResolvedKeys(new Set(["ult:33:21"]), new Map([["ult:33:21", false]]));
  assert(!next.has("ult:33:21"), "broken again shows again");
}
{
  console.log("[alignAttentionResolved] other chapters' keys are untouched and prev is not mutated");
  const prev = new Set(["ult:33:21"]);
  const next = mergeResolvedKeys(prev, new Map([["ust:34:2", true], ["ult:34:5", false]]));
  assert(next.has("ult:33:21") && next.has("ust:34:2") && !next.has("ult:34:5"), "merged set");
  assert(prev.size === 1 && !prev.has("ust:34:2"), "prev unchanged");
}

if (failed > 0) {
  console.error(`${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("alignAttentionResolved: all passed");
