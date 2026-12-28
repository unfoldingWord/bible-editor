// Where the Hebrew/Greek hover box goes (#1055). The box stays near the
// hovered word, but outside the whole block of source text around it, so it
// never covers the line being read. The block is the nearest
// [data-lex-region] ancestor (a UHB column, the aligner's source strip, an
// alignment card), else the verse's own source line ([data-lex-line]).
//
// Order of preference, using the box's measured size: below the block, above
// it, then beside it. Horizontally it is centered on the word; beside the
// block it is level with the word. A box too big for every side is cut to the
// room there is; it is never slid over the hovered word.

export type Rect = { top: number; bottom: number; left: number; right: number };
export type Size = { width: number; height: number };
type Side = "bottom" | "top" | "left" | "right";
export type LexFit = { side: Side; x: number; y: number; maxHeight: number | null };

// A box cut shorter than this shows little more than the lemma, so give up on
// clearing the whole block and clear just the hovered word instead.
const MIN_TRIMMED_HEIGHT = 160;

const clamp = (v: number, max: number) => Math.max(0, Math.min(v, max));

export function fitLexBox(region: Rect, word: Rect, box: Size, viewport: Size): LexFit {
  const { width: vw, height: vh } = viewport;
  const place = (side: Side, avoid: Rect, room: number): LexFit => {
    const height = Math.min(box.height, room);
    const maxHeight = height < box.height ? height : null;
    if (side === "bottom" || side === "top") {
      const x = clamp((word.left + word.right - box.width) / 2, vw - box.width);
      return { side, x, y: side === "bottom" ? avoid.bottom : avoid.top - height, maxHeight };
    }
    const y = clamp((word.top + word.bottom - height) / 2, vh - height);
    return { side, x: side === "left" ? avoid.left - box.width : avoid.right, y, maxHeight };
  };

  const roomRight = vw - region.right;
  const sides: { side: Side; width: number; height: number }[] = [
    { side: "bottom", width: vw, height: vh - region.bottom },
    { side: "top", width: vw, height: region.top },
    { side: "left", width: region.left, height: vh },
    { side: "right", width: roomRight, height: vh },
  ];
  // Beside the block, the roomier side first.
  if (roomRight > region.left) sides.push(...sides.splice(2, 1));

  const wide = sides.filter((s) => s.width >= box.width);
  const whole = wide.find((s) => s.height >= box.height);
  if (whole) return place(whole.side, region, whole.height);

  const tallest = wide.reduce<(typeof sides)[number] | null>((a, s) => (a && a.height >= s.height ? a : s), null);
  if (tallest && tallest.height >= MIN_TRIMMED_HEIGHT) return place(tallest.side, region, tallest.height);

  const below = vh - word.bottom;
  return below >= word.top ? place("bottom", word, below) : place("top", word, word.top);
}
