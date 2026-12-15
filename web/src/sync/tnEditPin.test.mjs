// Tests for web/src/sync/tnEditPin.ts (#1540): a translation note pins to the
// server version it was typed against, through rowEditPin.ts's rules.
// Prod case: EZK 48:35 note f8vy. Editor A removed "around" at v6; editor B's
// card still held the v5 text and saved it at If-Match v6, putting it back.

import assert from "node:assert/strict";
import { rebaseRowPin, rowPinBaseline } from "./rowEditPin.ts";
import { TN_PIN_KEYS, tnLocalOf, tnPinOf } from "./tnEditPin.ts";

let passed = 0;
const check = (cond, msg) => {
  assert.ok(cond, msg);
  console.log(`  ok: ${msg}`);
  passed++;
};

const V5 = "Alternate translation: [will be around 18,000 cubits]\\nSecond line";
const V6 = "Alternate translation: [will be 18,000 cubits]\\nSecond line";
const raw = (version, note, extra = {}) => ({
  quote: "סָבִיב",
  note,
  support_reference: "rc://*/ta/man/translate/translate-numbers",
  occurrence: 1,
  version,
  ...extra,
});
const localOf = (pin, over = {}) =>
  tnLocalOf(
    {
      quote: pin.shown.quote,
      note: pin.shown.note,
      supportRef: pin.shown.support_reference,
      pickedOccurrence: null,
      ...over,
    },
    pin,
  );

const pin5 = tnPinOf(raw(5, V5));
const row6 = tnPinOf(raw(6, V6));

check(pin5.shown.note.includes("\n") && pin5.raw.note === V5, "display form has real newlines; raw keeps the TSV text");

{
  const r = rebaseRowPin({ pin: pin5, row: row6, local: localOf(pin5), submitted: null, keys: TN_PIN_KEYS });
  check(
    r && r.pin.version === 6 && r.local.note === row6.shown.note,
    "f8vy: an untouched note held open follows the newer server text instead of keeping the old one",
  );
}
{
  const local = localOf(pin5, { note: "B typed over the v5 text" });
  check(
    rebaseRowPin({ pin: pin5, row: row6, local, submitted: null, keys: TN_PIN_KEYS }) === null,
    "typing in a note the server also changed keeps the v5 pin",
  );
  const patch = { note: "B typed over the v5 text" };
  const baseline = rowPinBaseline(pin5, patch);
  check(baseline.note === V5, "its Save carries the v5 raw text as the conflict baseline (so the 409 prompts)");
}
{
  const row6sr = tnPinOf(raw(6, V5, { support_reference: "rc://*/ta/man/translate/figs-explicit" }));
  const r = rebaseRowPin({
    pin: pin5,
    row: row6sr,
    local: localOf(pin5, { note: "B typed" }),
    submitted: null,
    keys: TN_PIN_KEYS,
  });
  check(
    r && r.pin.version === 6 && r.local.note === "B typed" && r.local.support_reference === "rc://*/ta/man/translate/figs-explicit",
    "another editor changed a different field: re-pin, keep the typing, show their field",
  );
}
{
  const nullOcc = tnPinOf(raw(5, V5, { occurrence: null }));
  const r = rebaseRowPin({
    pin: nullOcc,
    row: tnPinOf(raw(6, V6, { occurrence: null })),
    local: localOf(nullOcc),
    submitted: null,
    keys: TN_PIN_KEYS,
  });
  check(r && r.pin.version === 6, "a null occurrence reads as 1 on both sides and never holds the pin");
}
{
  const r = rebaseRowPin({
    pin: pin5,
    row: tnPinOf(raw(6, V5, { occurrence: 2 })),
    local: localOf(pin5, { pickedOccurrence: 3 }),
    submitted: null,
    keys: TN_PIN_KEYS,
  });
  check(r === null, "an unsaved translate pick whose occurrence the server also changed keeps the pin");
}
{
  const mine = "B's own text";
  const r = rebaseRowPin({
    pin: pin5,
    row: tnPinOf(raw(6, mine)),
    local: localOf(pin5, { note: `${mine} and more` }),
    submitted: { version: 5, rowVersion: 5, shown: { note: mine } },
    keys: TN_PIN_KEYS,
  });
  check(r && r.pin.version === 6 && r.local.note === `${mine} and more`, "own save landed while more typing followed: re-pin, keep the typing");
}

console.log(`tnEditPin: ${passed} passed`);
