import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { parseMidgardAsset } from "../src/sources/thorchain/MidgardUtils.ts";
import { MAYA, THORCHAIN, withAssetNames } from "../src/domain/Protocol.ts";

describe("parseMidgardAsset names (docs/specs/assets.md)", () => {
  for (const [asset, blockchain, currency, displayCurrency] of [
    ["BTC.BTC", "BTC", "BTC", "BTC"],
    ["ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48", "ETH", "USDC", "USDC"],
    ["THOR.RUNE", "THOR", "RUNE", "RUNE"],
    ["BTC/BTC", "THOR", "ThorSynth.BTC.BTC", "BTC/BTC"],
    ["ETH/THOR-0XA5F2211B9B8170F694421F2046281775E8468044", "THOR", "ThorSynth.ETH.THOR", "ETH/THOR"],
    ["BTC~BTC", "THOR", "BTC", "BTC~BTC"],
    ["BTC-BTC", "THOR", "BTC", "BTC-BTC"],
    ["ETH-USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48", "THOR", "USDC", "ETH-USDC"],
    ["X/RUJI", "THOR", "RUJI", "RUJI"],
    // Rujira's tokens Summ's catalogue lacks or names after another token: prefixed
    ["X/BRUNE", "THOR", "Rujira.BRUNE", "BRUNE"],
    ["X/YBRUNE", "THOR", "Rujira.YBRUNE", "YBRUNE"],
    ["X/SRUJI", "THOR", "Rujira.SRUJI", "SRUJI"],
    // The same tokens as Midgard lists them in a send: one name, so a bond's receipt and its send are one holding
    ["X/STAKING-X/RUJI", "THOR", "Rujira.SRUJI", "SRUJI"],
    ["X/STAKING-X/BRUNE", "THOR", "Rujira.YBRUNE", "YBRUNE"],
    // A denom made of several parts is named whole, so two of them never share a name (NAMI, BOW, STAKING)
    ["X/STAKING-TCY", "THOR", "X.STAKING-TCY", "X/STAKING-TCY"],
    ["X/STAKING-THOR.NAMI", "THOR", "X.STAKING-THOR.NAMI", "X/STAKING-THOR.NAMI"],
    ["X/BOW-XYK-X/RUJI-BTC-BTC", "THOR", "X.BOW-XYK-X.RUJI-BTC-BTC", "X/BOW-XYK-X/RUJI-BTC-BTC"],
    ["X/BOW-XYK-THOR.NAMI-BTC-BTC", "THOR", "X.BOW-XYK-THOR.NAMI-BTC-BTC", "X/BOW-XYK-THOR.NAMI-BTC-BTC"],
    ["X/NAMI-INDEX-NAV-THOR1ABC-RCPT", "THOR", "X.NAMI-INDEX-NAV-THOR1ABC-RCPT", "X/NAMI-INDEX-NAV-THOR1ABC-RCPT"],
    ["x/thor1abc/foo", "THOR", "X.THOR1ABC.FOO", "X/THOR1ABC/FOO"],
    // Should THORChain list one as a native asset, as it did x/ruji: the same name
    ["THOR.BRUNE", "THOR", "Rujira.BRUNE", "BRUNE"],
    // Only THORChain's: a token of that ticker on another chain is not Rujira's
    ["MAYA.BRUNE", "MAYA", "BRUNE", "BRUNE"],
  ]) {
    test(`${asset}`, () => {
      assert.deepEqual(parseMidgardAsset(asset), { blockchain, currency, displayCurrency });
    });
  }

  test("Maya uses its own prefix and chain", () => {
    assert.deepEqual(parseMidgardAsset("BTC/BTC", MAYA), {
      blockchain: "MAYA",
      currency: "MayaSynth.BTC.BTC",
      displayCurrency: "BTC/BTC",
    });
  });

  test("the config can prefix secured and trade assets", () => {
    const protocol = withAssetNames(THORCHAIN, { prefixSecuredAssets: true, prefixTradeAssets: true });

    assert.equal(
      parseMidgardAsset("ETH-USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48", protocol).currency,
      "ThorSecured.ETH.USDC",
    );
    assert.equal(parseMidgardAsset("BTC~BTC", protocol).currency, "ThorTrade.BTC.BTC");
    assert.equal(parseMidgardAsset("BTC/BTC", protocol).currency, "ThorSynth.BTC.BTC");
    assert.equal(parseMidgardAsset("BTC.BTC", protocol).currency, "BTC");
  });

  test("each option is independent, and Maya uses its own prefix", () => {
    const protocol = withAssetNames(MAYA, { prefixSecuredAssets: true });

    assert.equal(parseMidgardAsset("BTC-BTC", protocol).currency, "MayaSecured.BTC.BTC");
    assert.equal(parseMidgardAsset("BTC~BTC", protocol).currency, "BTC");
  });
});
