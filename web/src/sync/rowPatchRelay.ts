// This tab's relay of row PATCH outcomes across tabs (#1545 item 4). The logic
// lives in rowPatchOutcomes.ts so it is unit-tested; this module only wires it
// to the outbox. Loaded at import, like tnMoveRelay.ts, so a tab relays what
// it drains even before anything subscribes.

import { onOutboxDiscard, onOutboxResult } from "./outbox";
import { createRowPatchOutcomes } from "./rowPatchOutcomes";

const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("be-row-patch-outcomes") : null;

export const rowPatchRelay = createRowPatchOutcomes({ onResult: onOutboxResult, onDiscard: onOutboxDiscard, channel });

// Dev only: a hot reload would otherwise leave the old instance relaying.
import.meta.hot?.dispose(() => {
  rowPatchRelay.close();
  channel?.close();
});
