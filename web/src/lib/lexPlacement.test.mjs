// Tests for lexPlacement.ts (#1055). Run from web/:
//   node --experimental-strip-types --no-warnings src/lib/lexPlacement.test.mjs

import { fitLexBox } from "./lexPlacement.ts";

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    failed++;
  } else {
    console.log(`  ok: ${msg}`);
  }
}
const r = (top, bottom, left, right) => ({ top, bottom, left, right });
const box = (height) => ({ width: 316, height });
const vp = (width, height) => ({ width, height });

// Fits, checks it is on screen and clear of `avoid`, and returns the fit.
function fit(region, word, size, view, avoid, msg) {
  const f = fitLexBox(region, word, size, view);
  const h = f.maxHeight ?? size.height;
  const onScreen = f.x >= 0 && f.y >= 0 && f.x + size.width <= view.width && f.y + h <= view.height;
  const clear =
    f.x >= avoid.right || f.x + size.width <= avoid.left || f.y >= avoid.bottom || f.y + h <= avoid.top;
  assert(onScreen && clear, `${msg}: on screen and clear of the Hebrew`);
  return f;
}

// Rows mode: a two-line UHB block mid-screen → below, centered on the word.
let region = r(500, 590, 180, 820);
let word = r(510, 540, 400, 440);
let f = fit(region, word, box(280), vp(1400, 900), region, "room below");
assert(f.side === "bottom" && f.y === 590 && f.x === 420 - 158 && f.maxHeight === null, "room below → bottom");
// Same block, a box too tall for below → above.
f = fit(r(600, 690, 180, 820), r(610, 640, 400, 440), box(560), vp(1400, 900), r(600, 690, 180, 820), "tall box");
assert(f.side === "top" && f.y === 40, "too tall for below → top");
// Columns mode: the UHB column fills the height → the roomier side.
region = r(110, 890, 760, 1050);
f = fit(region, r(300, 330, 900, 950), box(280), vp(1400, 900), region, "tall column");
assert(f.side === "left" && f.x === 760 - 316 && f.y === 315 - 140, "tall column → left, level with the word");
region = r(110, 890, 150, 440);
f = fit(region, r(300, 330, 200, 250), box(280), vp(1400, 900), region, "tall column at left");
assert(f.side === "right" && f.x === 440, "tall column at left → right");

// Book mode, EZK 16:1 (the reported case): a long entry fits neither above
// nor below the verse → beside it. It used to slide over the hovered word.
region = r(430, 487, 170, 375);
f = fit(region, r(435, 465, 345, 373), box(571), vp(1400, 700), region, "book mode long entry");
assert(f.side === "right" && f.maxHeight === null, "book mode long entry → beside, uncut");
// An alignment card in the resource column, same story.
region = r(210, 295, 960, 1100);
f = fit(region, r(220, 250, 1040, 1080), box(445), vp(1400, 560), region, "alignment card long entry");
assert(f.side === "left" && f.maxHeight === null, "alignment card long entry → beside, uncut");

// Full-width block and a box too tall for above or below → cut to the room.
region = r(250, 330, 50, 1350);
f = fit(region, r(260, 290, 600, 640), box(560), vp(1400, 620), region, "wide block long entry");
assert(f.side === "bottom" && f.maxHeight === 290, "wide block long entry → cut to the larger side");
// The block fills the screen: only the hovered word can be kept clear.
region = r(60, 880, 50, 1350);
word = r(700, 730, 600, 640);
f = fit(region, word, box(560), vp(1400, 900), word, "block fills the screen");
assert(f.side === "top" && f.y === 140, "block fills the screen → above the word");
// Near the screen edge the box shifts sideways to stay on screen.
f = fit(r(100, 150, 0, 300), r(100, 130, 0, 40), box(280), vp(1400, 900), r(100, 150, 0, 300), "word at the edge");
assert(f.x === 0, "word at the edge → box starts at the edge");
// Window too short for the box beside the block → full window height.
region = r(100, 390, 760, 1050);
f = fit(region, r(200, 230, 900, 950), box(560), vp(1400, 400), region, "short window");
assert(f.side === "left" && f.y === 0 && f.maxHeight === 400, "short window → cut to the window height");

if (failed) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nlexPlacement.test.mjs: all assertions passed");
