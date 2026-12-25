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
    ["x/ruji", "THOR", "RUJI", "ruji"],
    // Rujira's tokens Summ's catalogue lacks or names after another token: prefixed
    ["X/BRUNE", "THOR", "Rujira.BRUNE", "BRUNE"],
    ["X/YBRUNE", "THOR", "Rujira.YBRUNE", "YBRUNE"],
    ["X/SRUJI", "THOR", "Rujira.SRUJI", "SRUJI"],
    // One not seen yet, e.g. one that shares its ticker with another token
    ["X/USDC", "THOR", "Rujira.USDC", "USDC"],
    ["x/perpusdc", "THOR", "Rujira.PERPUSDC", "perpusdc"],
    // The same tokens as Midgard lists them in a send: one name, so a bond's receipt and its send are one holding
    ["X/STAKING-X/RUJI", "THOR", "Rujira.SRUJI", "SRUJI"],
    ["X/STAKING-X/BRUNE", "THOR", "Rujira.YBRUNE", "YBRUNE"],
    ["X/STAKING-TCY", "THOR", "Rujira.STCY", "STCY"],
    ["X/STAKING-THOR.NAMI", "THOR", "Rujira.SNAMI", "SNAMI"],
    // Rujira's lending and pool shares: named by what they are a share of
    ["X/GHOST-VAULT/BTC-BTC", "THOR", "RujiraLend.BTC.BTC", "X/GHOST-VAULT/BTC-BTC"],
    ["X/GHOST-VAULT/RUNE", "THOR", "RujiraLend.THOR.RUNE", "X/GHOST-VAULT/RUNE"],
    ["X/GHOST-VAULT/X/RUJI", "THOR", "RujiraLend.THOR.RUJI", "X/GHOST-VAULT/X/RUJI"],
    [
      "x/ghost-vault/tron-usdt-tr7nhqjekqxgtci8q8zy4pl8otszgjlj6t",
      "THOR",
      "RujiraLend.TRON.USDT",
      "X/GHOST-VAULT/TRON-USDT-TR7NHQJEKQXGTCI8Q8ZY4PL8OTSZGJLJ6T",
    ],
    ["X/BOW-XYK-X/RUJI-RUNE", "THOR", "RujiraLP.THOR.RUJI.THOR.RUNE", "X/BOW-XYK-X/RUJI-RUNE"],
    ["X/BOW-XYK-TCY-BTC-BTC", "THOR", "RujiraLP.THOR.TCY.BTC.BTC", "X/BOW-XYK-TCY-BTC-BTC"],
    ["X/BOW-XYK-ETH-ETH-BTC-BTC", "THOR", "RujiraLP.ETH.ETH.BTC.BTC", "X/BOW-XYK-ETH-ETH-BTC-BTC"],
    ["X/BOW-XYK-THOR.NAMI-BTC-BTC", "THOR", "RujiraLP.THOR.NAMI.BTC.BTC", "X/BOW-XYK-THOR.NAMI-BTC-BTC"],
    [
      "x/bow-xyk-eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48-base-usdc-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      "THOR",
      "RujiraLP.ETH.USDC.BASE.USDC",
      "X/BOW-XYK-ETH-USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48-BASE-USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913",
    ],
    // Any other denom made of several parts is named whole, so two of them never share a name (NAMI, BOW)
    ["X/BOW-NEW-BTC-BTC", "THOR", "X.BOW-NEW-BTC-BTC", "X/BOW-NEW-BTC-BTC"],
    ["X/BOW-XYK-BTC-BTC", "THOR", "X.BOW-XYK-BTC-BTC", "X/BOW-XYK-BTC-BTC"],
    ["X/GHOST-VAULT/X/THOR1ABC/FOO", "THOR", "X.GHOST-VAULT.X.THOR1ABC.FOO", "X/GHOST-VAULT/X/THOR1ABC/FOO"],
    ["X/STAKING-BTC-BTC", "THOR", "X.STAKING-BTC-BTC", "X/STAKING-BTC-BTC"],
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
