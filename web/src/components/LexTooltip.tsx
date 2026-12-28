// Hover Tooltip for Hebrew/Greek source words. Same as MUI Tooltip, but it
// opens outside the block of source text around the word instead of right
// under the word, so it doesn't cover the line being read (#1055). The
// placement rule lives in lib/lexPlacement.ts.

import { useState } from "react";
import { Tooltip, type TooltipProps } from "@mui/material";
import { fitLexBox, type Rect } from "../lib/lexPlacement";

// Space between the box and the block, and between the box and the screen edge.
const GAP = 8;

// The part of Popper's modifier arguments lexFit uses.
type LexFitArgs = {
  state: { elements: { popper: HTMLElement }; modifiersData: { popperOffsets?: { x: number; y: number } } };
};

function regionOf(word: HTMLElement): HTMLElement {
  return (
    word.closest<HTMLElement>("[data-lex-region]") ??
    word.closest<HTMLElement>("[data-lex-line]") ??
    word
  );
}

// Popper props that place the hover box for `word` outside its block. Also
// used by HebrewLine's one hover box per line (#899). Built once per open: a
// new anchorEl or popperOptions object makes the Popper rebuild, which shows
// as a flicker.
export function lexPopperPlacement(word: HTMLElement) {
  let last: { region: Rect; word: DOMRect } | null = null;
  // Read live so a scroll while open keeps the box beside the block. A word
  // that re-mounted while open measures as zeros; keep the last rects.
  const rects = () => {
    if (last && !word.isConnected) return last;
    last = { region: regionOf(word).getBoundingClientRect(), word: word.getBoundingClientRect() };
    return last;
  };
  return {
    placement: "bottom" as const,
    anchorEl: { getBoundingClientRect: () => rects().word },
    sx: {
      pointerEvents: "none",
      "& .MuiTooltip-tooltip": {
        // The same gap on every side, since lexFit picks the side, not Popper.
        // !important beats MUI's per-placement margins.
        margin: `${GAP}px !important`,
        maxHeight: "var(--lex-max-h, none)",
        boxSizing: "border-box",
        overflow: "hidden",
      },
    },
    popperOptions: {
      // Fixed, so a box past the bottom/right edge never makes the page
      // scrollable: in Chrome the scrollbar that appeared narrowed the page,
      // the word slid from under the cursor, and the box flashed (#1561).
      strategy: "fixed" as const,
      modifiers: [
        // lexFit replaces both: sliding a long box onto the screen put it over
        // the hovered word.
        { name: "flip", enabled: false },
        { name: "preventOverflow", enabled: false },
        // x/y from lexFit are top-left corners.
        { name: "computeStyles", options: { adaptive: false } },
        {
          name: "lexFit",
          enabled: true,
          phase: "main" as const,
          requires: ["popperOffsets"],
          fn: ({ state }: LexFitArgs) => {
            const el = state.elements.popper;
            el.style.removeProperty("--lex-max-h");
            const box = { width: el.offsetWidth, height: el.offsetHeight };
            const { region, word: wordRect } = rects();
            // clientWidth: a page scrollbar is not room for the box.
            const { clientWidth: width, clientHeight: height } = document.documentElement;
            const fit = fitLexBox(region, wordRect, box, { width, height });
            if (fit.maxHeight != null) {
              el.style.setProperty("--lex-max-h", `${Math.max(0, fit.maxHeight - 2 * GAP)}px`);
            }
            state.modifiersData.popperOffsets = { x: fit.x, y: fit.y };
          },
        },
      ],
    },
  };
}

export function LexTooltip({ onOpen, slotProps, ...rest }: TooltipProps) {
  const [placed, setPlaced] = useState<ReturnType<typeof lexPopperPlacement> | null>(null);
  const handleOpen = (e: React.SyntheticEvent) => {
    const word = (e.currentTarget ?? e.target) as HTMLElement | null;
    if (word instanceof HTMLElement) setPlaced(lexPopperPlacement(word));
    onOpen?.(e);
  };
  const popper = slotProps?.popper;
  return (
    <Tooltip
      {...rest}
      onOpen={handleOpen}
      slotProps={{
        ...slotProps,
        popper: {
          ...(typeof popper === "object" ? popper : {}),
          ...(placed ?? {}),
        },
      }}
    />
  );
}
