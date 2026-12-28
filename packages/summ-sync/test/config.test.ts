import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULTS, loadConfig, parseConfig } from "../src/config.ts";

test("a missing config gives the defaults", () => {
  assert.deepEqual(loadConfig(mkdtempSync(join(tmpdir(), "summ-sync-"))), DEFAULTS);
});

test("a config overrides the defaults it names", () => {
  const dir = mkdtempSync(join(tmpdir(), "summ-sync-"));
  writeFileSync(
    join(dir, "summ-sync.json"),
    JSON.stringify({ managedSources: ["thorchain"], filedBefore: "2024-01-01" }),
  );
  assert.deepEqual(loadConfig(dir), {
    managedChains: ["THOR", "MAYA"],
    managedSources: ["thorchain"],
    filedBefore: "2024-01-01",
    timezone: "UTC",
    extraDirs: [],
    keepExtra: [],
    hold: [],
    deleteManualEntries: [],
    ignoreImportLegs: [],
    setPrices: [],
    collateralWithdrawalCostBase: null,
    accept: [],
    taxYearStart: null,
  });
});

test("a config with wrong types is refused", () => {
  assert.throws(() => parseConfig('{"managedChains": "THOR"}'), /managedChains must be a list/);
  assert.throws(() => parseConfig('{"filedBefore": "July 2025"}'), /filedBefore must be a date/);
  assert.throws(() => parseConfig('{"timezone": "Mars/Base"}'), /timezone must be an IANA name/);
  for (const bad of ['"market"', "true", '""'])
    assert.throws(
      () => parseConfig(`{"collateralWithdrawalCostBase": ${bad}}`),
      /collateralWithdrawalCostBase must be "deposit-value" or "market-value"/,
    );
  assert.throws(() => parseConfig('{"keepExtra": "x.csv:1"}'), /keepExtra must be a list/);
  assert.throws(() => parseConfig('{"hold": ["x"]}'), /hold must be a list/);
  assert.throws(() => parseConfig('{"hold": [{"id": "x", "reason": " "}]}'), /each with a reason/);
  assert.throws(() => parseConfig(`{"hold": [{"id": "x", "txid": "${"a".repeat(64)}", "reason": "r"}]}`), /hold must/);
  assert.throws(() => parseConfig('{"hold": [{"txid": "abc", "reason": "r"}]}'), /hold must/);
  assert.throws(() => parseConfig(`{"hold": [{"txid": "${"0".repeat(64)}", "reason": "r"}]}`), /hold must/);
});

test("a hold names a row ID or a txid", () => {
  const hold = [
    { id: "x", reason: "pending" },
    { txid: "A".repeat(64), reason: "pending" },
  ];
  assert.deepEqual(parseConfig(JSON.stringify({ hold })).hold, hold);
});

test("deleteManualEntries needs a leg, currency, quantity and reason", () => {
  const entry = { legId: "l", currency: "BTC", quantity: 1, reason: "why" };
  assert.deepEqual(parseConfig(JSON.stringify({ deleteManualEntries: [entry] })).deleteManualEntries, [entry]);
  for (const bad of [
    { ...entry, reason: " " },
    { ...entry, quantity: "1" },
    { ...entry, legId: "" },
    { ...entry, currency: "" },
    "l",
  ]) {
    assert.throws(() => parseConfig(JSON.stringify({ deleteManualEntries: [bad] })), /deleteManualEntries must be/);
  }
});

test("deleteManualEntries may not name a leg twice", () => {
  const entry = { legId: "l", currency: "BTC", quantity: 1, reason: "why" };
  assert.throws(() => parseConfig(JSON.stringify({ deleteManualEntries: [entry, entry] })), /names a leg twice/);
});

test("ignoreImportLegs needs a leg, currency, quantity and reason, once, and not in deleteManualEntries too", () => {
  const entry = { legId: "l", currency: "BTC", quantity: 1, reason: "duplicate" };
  assert.deepEqual(parseConfig(JSON.stringify({ ignoreImportLegs: [entry] })).ignoreImportLegs, [entry]);
  for (const bad of [{ ...entry, legId: "" }, { ...entry, quantity: "1" }, { ...entry, reason: " " }, { legId: "l" }]) {
    assert.throws(() => parseConfig(JSON.stringify({ ignoreImportLegs: [bad] })), /ignoreImportLegs must be/);
  }
  assert.throws(() => parseConfig(JSON.stringify({ ignoreImportLegs: [entry, entry] })), /names a leg twice/);
  assert.throws(
    () => parseConfig(JSON.stringify({ ignoreImportLegs: [entry], deleteManualEntries: [entry] })),
    /both deleteManualEntries and ignoreImportLegs/,
  );
  assert.throws(() => parseConfig(JSON.stringify({ ignoreImportLegs: [{ ...entry, reason: "<why>" }] })), /<why>/);
});

test("setPrices needs a row ID, a price above 0 and a reason, once per row", () => {
  const entry = { id: "row-1", price: 100, reason: "agreed price" };
  assert.deepEqual(parseConfig(JSON.stringify({ setPrices: [entry] })).setPrices, [entry]);
  for (const bad of [
    { ...entry, id: "" },
    { ...entry, price: "100" },
    { ...entry, price: 0 },
    { ...entry, price: -1 },
    { ...entry, price: null },
    { ...entry, reason: " " },
    { id: "row-1", price: 100 },
    "row-1",
  ]) {
    assert.throws(() => parseConfig(JSON.stringify({ setPrices: [bad] })), /setPrices must be/, JSON.stringify(bad));
  }
  assert.throws(() => parseConfig('{"setPrices": {}}'), /setPrices must be/);
  assert.throws(() => parseConfig(JSON.stringify({ setPrices: [entry, entry] })), /names a row twice/);
  assert.throws(() => parseConfig(JSON.stringify({ setPrices: [{ ...entry, reason: "<why>" }] })), /<why>/);
});
