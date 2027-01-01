// Fallback when no public tx of the same shape exists: rewrite a private tx so it can't be
// traced back on-chain (docs/specs/fixtures.md). Addresses, txids and affiliate names are replaced
// with placeholders, every date is set to one fixed value (the hand-made cases' 2020-12-31 13:00 UTC), every block
// height to one height that maps the case as its own did (caseHeight), every USD price to 1, and every amount is
// replaced by its rank among the case's amounts: the smallest becomes 10, the next 20, and so on. That keeps what the
// mappers depend on (equal amounts stay equal, a larger amount stays larger) and nothing else: no size, no
// ratio such as a swap's exchange rate. The output must still be reviewed by hand before it is committed.

import type { Action } from "@xchainjs/xchain-midgard";
import { getProtocol, type Protocol } from "../domain/Protocol.ts";
import { affiliateCut, amountBeforeCut, inboundCoin, leavesListed } from "../interpret/midgard/affiliate.ts";
import { messageRanPrefix } from "../interpret/midgard/failed.ts";
import { isFirstEntry } from "../interpret/midgard/tcy.ts";
import { isDonateAdd } from "../sources/store/Sources.ts";
import {
  affiliateBps,
  isAddAfterCut,
  isSwapAfterCut,
  SWAP_CUT_BEFORE_HEIGHT,
} from "../sources/thorchain/MidgardUtils.ts";
import type { TcyClaimData } from "../sources/tcy/TcyClaimService.ts";
import { type GoldenCaseInput, runCaseLayers } from "./GoldenCase.ts";

// Rank 1 is 10 (in base units at 8 decimals), rank 2 is 20, …
export const RANK_STEP = 1_000_000_000n;

// Every date becomes this moment, as in the hand-made cases. A fixed value carries nothing about the original
// transaction; the mappers only write it out.
export const FIXED_TIME = new Date("2020-12-31T13:00:00Z");
// Every height becomes this one, below every cutoff, unless a rule of the case's mappers reads it otherwise
export const FIXED_HEIGHT = "1000000";

// The heights at which a mapper's rule changes: a failed tx's fee from failedTxFeeFromHeight, an affiliate cut taken
// from a deposit before SWAP_CUT_BEFORE_HEIGHT (docs/specs/fixtures.md). A new height rule adds its cutoff here, and
// an anonymised case of its action type whose original was above the cutoff is anonymised again.
export function heightCutoffs(protocol: Protocol): number[] {
  const cut = SWAP_CUT_BEFORE_HEIGHT[protocol.id];
  return [protocol.failedTxFeeFromHeight, cut?.nativeAsset, cut?.otherAsset]
    .filter((height): height is number => height !== undefined)
    .sort((a, b) => a - b);
}

export interface CaseHeight {
  height: string;
  // Why it is not the lowest height that maps the case the same, when it is not: to tell the reviewer
  note?: string;
}

/**
 * The one height an anonymised case gets: the lowest of FIXED_HEIGHT and the protocol's cutoffs at or below its own
 * height that maps the case to the same rows and issue kinds as its own height. So it says no more about when the tx
 * was than a rule of its mappers needs. A case no mapper maps yet can't show which rules read its height, so it gets
 * its band's start, which every listed rule reads as the original, and a note. When no candidate maps it the same, a
 * height rule is missing from heightCutoffs: that refuses.
 */
export function caseHeight(input: GoldenCaseInput): CaseHeight {
  const own = Number((input.data as { height?: unknown }).height);
  if (!Number.isInteger(own)) {
    return { height: FIXED_HEIGHT };
  }

  const cutoffs = heightCutoffs(getProtocol(input.protocol)).filter((cutoff) => cutoff <= own);
  const bandStart = String(cutoffs.at(-1) ?? FIXED_HEIGHT);
  const mapped = (height: number) => {
    try {
      const { rows, issues } = runCaseLayers(withHeight(input, height));
      if (issues.some((issue) => issue.kind === "unsupported")) {
        return null;
      }
      // A row's ID may hash the height and its description quote it: neither is a rule reading it
      const fields = (rows as Record<string, unknown>[]).map(({ id: _id, description: _description, ...rest }) => rest);
      return JSON.stringify([fields, issues.map((issue) => issue.kind)]);
    } catch {
      return null;
    }
  };

  const want = mapped(own);
  if (want === null) {
    return {
      height: bandStart,
      note: `the case maps to no rows yet, so every height is set to its band's start (${bandStart}), which says more about when the tx was than its rules may need. Once its mapper exists, move this case's folder aside and anonymise the original again: it then gets the lowest height that maps it the same.`,
    };
  }
  const lowest = [Number(FIXED_HEIGHT), ...cutoffs].find((height) => mapped(height) === want);
  if (lowest === undefined) {
    throw new Error(
      `no height maps the case as its own height (${own}) does, not even its band's start: a rule reading the height has a cutoff missing from heightCutoffs (src/fixtures/Anonymise.ts)`,
    );
  }
  return { height: String(lowest) };
}

// Every height of a case set to one, under the keys the mappers read heights from (the Anonymiser also sets those in
// Cosmos event attributes and JSON inside strings, which no mapper reads a height from)
function withHeight<T>(value: T, height: number, key?: string): T {
  if (Array.isArray(value)) {
    return value.map((item) => withHeight(item, height, key)) as T;
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withHeight(v, height, k)])) as T;
  }
  if (
    key &&
    HEIGHT_KEY.test(key) &&
    (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)))
  ) {
    return (typeof value === "number" ? height : String(height)) as T;
  }
  return value;
}

// A golden case anonymised, at its caseHeight, with what the reviewer should know: why that height, and whether it
// maps to other row types or issues than the original (a rule's arithmetic that keepSums does not keep)
export function anonymiseCase(input: GoldenCaseInput): { input: GoldenCaseInput; note?: string } {
  if (input.bondReads) {
    // Every provider's bond at real heights: nothing to anonymise it by. Use a public wallet's (fixture bond)
    throw new Error("a case of bond reads can't be anonymised: add one from a public wallet with fixture bond");
  }

  const { height, note } = caseHeight(input);
  const anonymised = new Anonymiser(height).anonymise(input);
  const before = rowShape(input);
  const after = rowShape(anonymised);
  const differs =
    before !== null && before !== after
      ? `the anonymised case maps to other row types or issues than the original (${before} before, ${after ?? "none"} after): a rule's arithmetic on amounts that ranking breaks; fix it in keepSums before committing`
      : undefined;
  const notes = [note, differs].filter(Boolean);
  return { input: anonymised, ...(notes.length ? { note: notes.join("\n\n") } : {}) };
}

// A case's row types and issue kinds, or null when it maps to nothing yet
function rowShape(input: GoldenCaseInput): string | null {
  try {
    const { rows, issues } = runCaseLayers(input);
    if (issues.some((issue) => issue.kind === "unsupported")) return null;
    const types = (rows as Record<string, string>[]).map((row) => `${row.type} ${row.baseCurrency}`);
    return [...types, ...issues.map((issue) => issue.kind)].join(", ") || "no rows";
  } catch {
    return null;
  }
}

// A USD price is only copied into the reference price column, or multiplied with amounts for a position's value
// (docs/specs/prices.md): a fixed price keeps both working and says nothing about the time
export const FIXED_PRICE_USD = "1";

// Wallet addresses: EVM (not a token contract inside an asset name such as ETH.USDC-0X…), bech32 (THORChain,
// Maya, Cosmos chains, BTC/LTC segwit, BNB), Bitcoin Cash, base58 (BTC/LTC/DOGE legacy, DASH, ZEC, TRON, XRP,
// Solana) and bech32 public keys
const ADDRESS_PATTERN = new RegExp(
  [
    "(?<![-.])\\b0x[0-9a-fA-F]{40}\\b",
    "\\b(?:thor|sthor|maya|smaya|cosmos|kujira|terra|osmo|bc|ltc|bnb|tb)1[02-9ac-hj-np-z]{20,90}\\b",
    "\\b(?:thor|maya)pub1[02-9ac-hj-np-z]{20,}\\b",
    "\\b(?:bitcoincash:)?q[02-9ac-hj-np-z]{40,}\\b",
    "\\b(?:t1|[13DLMXTr])[1-9A-HJ-NP-Za-km-z]{24,34}\\b",
    "\\b[1-9A-HJ-NP-Za-km-z]{32,44}\\b",
  ].join("|"),
  "gi",
);
const TXID_PATTERN = /\b(?:0x)?[0-9A-Fa-f]{64}\b/g;

// Every number is ranked as an amount unless its key is here: values that describe the protocol, not the
// transaction. (Dates, heights and prices are fixed separately.) Ranking by default means an amount field
// nobody listed can't slip through.
const KEEP_KEYS = new Set(["decimals", "contract_version", "code"]);
const NUMBER = /^-?\d+(\.\d+)?$/;
const DATE_KEYS = new Set(["date"]);
const ISO_TIME_KEYS = new Set(["timestamp"]);
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const HEIGHT_KEY = /height$/i;
// An EVM receipt's quantities are hex (docs/specs/fees.md): its block is fixed, and its fee (gas used × price + L1
// fee, in wei) is ranked as one amount, at 8 decimals like the others
const HEX_BLOCK_KEYS = new Set(["blockNumber"]);
const HEX_QUANTITY = /^0x[0-9a-f]+$/i;
const WEI_PER_BASE_UNIT = 10n ** 10n;
const PRICE_KEY = /priceusd$/i;
// Coins such as '100x/ruji,20rune' (contract funds, Cosmos transfer amounts and fees)
const COINS_PATTERN = /^\d+[a-z][a-z0-9/._-]*(,\d+[a-z][a-z0-9/._-]*)*$/i;
// A signature, public key or other base64 blob: unique to one tx or wallet. Base64 without + / = looks
// like any long word, so it counts only under these keys.
const BASE64 = /^[A-Za-z0-9+/]{40,}={0,2}$/;
const BLOB_KEYS = new Set(["signature", "signatures", "key", "pub_key", "public_key"]);
// An asset in a memo starts with its chain: BTC.BTC, BTC/BTC, BTC~BTC, BTC-BTC, ETH.USDC-0X…, x/ruji. Anything
// else with a separator (e.g. affiliates 'abc/xyz') is a name.
const MEMO_ASSET =
  /^(?:THOR|MAYA|BTC|ETH|BSC|BNB|AVAX|BASE|ARB|GAIA|DOGE|LTC|BCH|DASH|KUJI|XRD|TRON|SOL|XRP|ZEC|TERRA|X)[./~-][A-Za-z0-9._~/-]+$/i;
// CosmWasm contracts have 32-byte addresses (wallets have 20); they are public, and mappers look them up
const CONTRACT_ADDRESS_PATTERN = /^(thor|maya)1[02-9ac-hj-np-z]{58}$/i;

function isReceipt(value: any): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.gasUsed === "string" &&
    HEX_QUANTITY.test(value.gasUsed) &&
    typeof value.effectiveGasPrice === "string" &&
    HEX_QUANTITY.test(value.effectiveGasPrice)
  );
}

// The memo field of the affiliates' fees: =:ASSET:DEST:LIMIT:AFFILIATE:FEE, +:POOL:PAIRED:AFFILIATE:FEE (MidgardUtils)
function feeField(memo: string): number | undefined {
  const action = memo.split(":")[0].toLowerCase();
  if (["=", "s", "swap", "lo", "limito", "=<"].includes(action)) return 5;
  if (["+", "a", "add"].includes(action)) return 4;
  return undefined;
}

export class Anonymiser {
  private readonly height: string;

  constructor(height: string = FIXED_HEIGHT) {
    this.height = height;
  }

  private addresses = new Map<string, string>();
  private txids = new Map<string, string>();
  private names = new Map<string, string>();
  private blobs = new Map<string, string>();

  // Amounts seen in the first pass, then each one's rank
  private collecting = false;
  private integers = new Set<bigint>();
  private decimals = new Set<string>();
  private ranks = new Map<string, string>();
  // An affiliate's fee in basis points, ranked among the case's fees: 10, 20, … bps
  private feeBps = new Set<bigint>();

  // Two passes: the first collects every amount, the second replaces each by its rank
  anonymise<T>(input: T): T {
    // Trimmed before the passes, so a placeholder's amount is ranked with the rest
    const data = trimTcyClaim(input);
    this.collecting = true;
    this.walk(data, undefined);
    this.collecting = false;

    [...this.integers]
      .sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
      .forEach((value, i) => this.ranks.set(value.toString(), (BigInt(i + 1) * RANK_STEP).toString()));
    // Decimals (e.g. Rujira prices) are ranked among themselves, keeping a fraction
    [...this.decimals]
      .sort((x, y) => Number(x) - Number(y))
      .forEach((value, i) => this.ranks.set(`d:${value}`, `${(i + 1) * 10}.5`));
    [...this.feeBps]
      .sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
      .forEach((value, i) => this.ranks.set(`bps:${value}`, `${(i + 1) * 10}`));
    this.keepSums(data as Partial<GoldenCaseInput>);

    return this.walk(data, undefined) as T;
  }

  // The amounts a mapper works out from others: ranks keep their order, not sums, so each is ranked again from the
  // amounts it is made of. Every place an amount appears moves with it, as one rank stands for one value.
  private keepSums(input: Partial<GoldenCaseInput>) {
    const action = input.data as Action | undefined;
    if (!action?.type || !Array.isArray(action.in)) {
      return;
    }
    const rank = (amount: string) => BigInt(this.ranks.get(BigInt(amount).toString()) ?? amount);
    const set = (amount: string, ranked: bigint) => this.ranks.set(BigInt(amount).toString(), ranked.toString());

    // A deposit Midgard lists after the affiliate cut (docs/specs/fees.md): listed = deposit − each cut. With THORNode's
    // coin the deposit is that; without it the mapper finds the deposit that leaves the listed coin exactly. Only an
    // original that agrees is ranked again, so one that does not keeps its warning
    const protocol = getProtocol(input.protocol);
    const isSwap = (action.type === "swap" || action.type === "refund") && isSwapAfterCut(action, protocol);
    if (isSwap || isAddAfterCut(action)) {
      const bps = affiliateBps(action);
      const ranked = bps.map((b) => {
        const fee = this.ranks.get(`bps:${b}`);
        // A fee left unranked would carry the real rate into the ranked amounts
        if (fee === undefined) throw new Error(`an affiliate fee of ${b} bps was not ranked: extend feeField`);
        return BigInt(fee);
      });
      const less = (deposit: bigint) => deposit - ranked.reduce((sum, b) => sum + affiliateCut(deposit, b), 0n);
      const keep = (listed: string, deposit?: string) => {
        const agrees = deposit
          ? leavesListed(BigInt(deposit), bps, BigInt(listed))
          : amountBeforeCut(BigInt(listed), bps) !== undefined;
        const value = less(rank(deposit ?? listed));
        // Past one rank step below its deposit it could cross another amount
        if (agrees && value > rank(deposit ?? listed) - RANK_STEP) set(listed, value);
      };

      // A partly filled swap: the mapper cuts the coin swapped, without THORNode's coin, until the rest is returned;
      // then Midgard's deposited coin, with it (swap.ts sentCoin). Each is kept, so either reading holds
      const deposited = action.metadata?.swap?.streamingSwapMeta?.depositedCoin;
      const coin = action.in[0]?.coins?.[0];
      if (isSwap && coin && deposited?.asset === coin.asset && BigInt(deposited.amount) > BigInt(coin.amount)) {
        const observed = inboundCoin({ thornodeTxs: input.thornodeTxs ?? [] }, action.in[0].txID ?? "", coin.asset);
        keep(coin.amount);
        keep(
          deposited.amount,
          observed && BigInt(observed.amount) > BigInt(deposited.amount) ? observed.amount : undefined,
        );
      } else {
        for (const tx of action.in) {
          for (const c of tx.coins ?? []) {
            // A savers add has no cut of its own (liquidity.ts)
            if (c.asset.includes("/")) continue;
            const observed = inboundCoin({ thornodeTxs: input.thornodeTxs ?? [] }, tx.txID ?? "", c.asset);
            // THORNode's coin is the listed one: nothing was cut from what Midgard lists
            if (observed?.amount === c.amount) continue;
            keep(c.amount, observed && BigInt(observed.amount) > BigInt(c.amount) ? observed.amount : undefined);
          }
        }
      }
    }

    // A Maya liquidity auction's side less the deposits found is what the auction supplied (docs/specs/maya.md): above,
    // equal to or below them as in the original. Above or below, half a step apart, it is no other amount's rank
    const sends = input.inbounds ?? [];
    const side = action.in.find((tx) => !tx.txID)?.coins?.[0];
    if (isDonateAdd(action) && side && sends.length) {
      const amounts = sends.map((send) => send.in[0]?.coins?.[0]?.amount ?? "0");
      const extra = BigInt(side.amount) - amounts.reduce((sum, a) => sum + BigInt(a), 0n);
      const found = amounts.reduce((sum, a) => sum + rank(a), 0n);
      set(side.amount, found + (extra > 0n ? RANK_STEP / 2n : extra < 0n ? -RANK_STEP / 2n : 0n));
    }
  }

  private walk(value: any, key: string | undefined): any {
    if (Array.isArray(value)) {
      return value.map((item) => this.walk(item, key));
    }

    // A Cosmos event attribute: its own key says what the value is
    if (
      value !== null &&
      typeof value === "object" &&
      typeof value.key === "string" &&
      typeof value.value === "string" &&
      Object.keys(value).length === 2
    ) {
      return { key: value.key, value: this.anonymiseString(value.value, value.key) };
    }

    if (isReceipt(value)) {
      return this.anonymiseReceipt(value);
    }

    // A bundle's prices by asset, and its inbounds' (docs/specs/prices.md): each a USD price
    if ((key === "usdPrices" || key === "inboundUsdPrices") && value !== null && typeof value === "object") {
      return Object.fromEntries(Object.keys(value).map((asset) => [asset, FIXED_PRICE_USD]));
    }

    // A loan's collateral prices, by each open's txid
    if (key === "loanOpenUsdPrices" && value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.keys(value).map((txid) => [this.anonymiseString(txid, "txid"), FIXED_PRICE_USD]),
      );
    }

    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.walk(v, k)]));
    }

    if (typeof value === "string") {
      return this.anonymiseString(value, key);
    }

    // THORNode gives some heights and amounts as numbers
    if (typeof value === "number" && key && HEIGHT_KEY.test(key)) {
      return Number(this.height);
    }

    if (typeof value === "number" && key && ISO_TIME_KEYS.has(key)) {
      return Number(this.anonymiseString(value.toString(), key));
    }

    if (typeof value === "number" && Number.isFinite(value) && !(key && (KEEP_KEYS.has(key) || DATE_KEYS.has(key)))) {
      // Large integers would print as 1e+21; BigInt gives every digit
      return Number(this.scale(Number.isInteger(value) ? BigInt(value).toString() : value.toString()));
    }

    return value;
  }

  // The fee is what the mappers read: ranked as one amount, then written back as 1 gas at that price
  private anonymiseReceipt({ gasUsed, effectiveGasPrice, l1Fee, ...rest }: any): any {
    const wei = BigInt(gasUsed) * BigInt(effectiveGasPrice) + BigInt(l1Fee ?? 0);
    const baseUnits = (wei + WEI_PER_BASE_UNIT - 1n) / WEI_PER_BASE_UNIT;
    const ranked = BigInt(this.scale(baseUnits.toString())) * WEI_PER_BASE_UNIT;
    return { ...this.walk(rest, undefined), gasUsed: "0x1", effectiveGasPrice: `0x${ranked.toString(16)}` };
  }

  private anonymiseString(value: string, key: string | undefined): string {
    // A name replaced in a memo is replaced wherever else it appears (e.g. as an output address)
    if (!this.collecting && this.names.has(value)) {
      return this.names.get(value)!;
    }

    // JSON inside a string (e.g. a contract msg) is anonymised like the rest
    if (/^\s*[[{]/.test(value)) {
      try {
        return JSON.stringify(this.walk(JSON.parse(value), key));
      } catch {
        // not JSON
      }
    }

    if (key && DATE_KEYS.has(key) && /^\d{19}$/.test(value)) {
      // Midgard dates are nanoseconds
      return (BigInt(FIXED_TIME.getTime()) * 1_000_000n).toString();
    }

    if (key && DATE_KEYS.has(key) && /^\d{10}$/.test(value)) {
      // TCY distribution dates are seconds
      return (FIXED_TIME.getTime() / 1000).toString();
    }

    if (key && ISO_TIME_KEYS.has(key) && /^\d{13}$/.test(value)) {
      // Viewblock timestamps are milliseconds
      return FIXED_TIME.getTime().toString();
    }

    if ((key && ISO_TIME_KEYS.has(key) && !isNaN(Date.parse(value))) || ISO_TIME.test(value)) {
      return FIXED_TIME.toISOString().replace(/\.000Z$/, "Z");
    }

    if (key && HEX_BLOCK_KEYS.has(key) && HEX_QUANTITY.test(value)) {
      return `0x${BigInt(FIXED_HEIGHT).toString(16)}`;
    }

    if (key && HEIGHT_KEY.test(key) && /^\d+$/.test(value)) {
      return this.height;
    }

    if (key && PRICE_KEY.test(key) && value !== "" && !isNaN(Number(value))) {
      return FIXED_PRICE_USD;
    }

    // Why a refund or a failed deposit happened, in free text that can quote amounts and addresses. Whether the
    // message ran (the SDK's prefix, out of gas) decides a failed deposit's fee, so that start is kept
    if (key === "reason") {
      const ran = messageRanPrefix(value);
      // Which message of a multi-message tx failed is no rule's business, and a rare shape
      return ran ? `${ran.replace(/index: \d+/, "index: 0").replace(/:?\s*$/, ": ")}anonymised` : "anonymised";
    }

    // An account sequence (<address>/<n>) counts the wallet's txs
    if (key === "acc_seq") {
      return value.replace(/\/\d+$/, "/1").replace(ADDRESS_PATTERN, (match) => this.replaceAddress(match));
    }

    if (key === "affiliateAddress") {
      return value
        .split("/")
        .map((name) => this.replaceName(name))
        .join("/");
    }

    // Midgard's fee of the affiliate it names, read when there is no memo (MidgardUtils)
    if (key === "affiliateFee" && /^\d+$/.test(value)) {
      return this.bps(value);
    }

    if (key === "memo") {
      return this.anonymiseMemo(value);
    }

    if (NUMBER.test(value) && !(key && KEEP_KEYS.has(key))) {
      return this.scale(value);
    }

    // Before addresses: part of a signature can look like an address, which would leave the rest
    if (BASE64.test(value) && (/[+/=]/.test(value) || (key !== undefined && BLOB_KEYS.has(key)))) {
      return this.replaceBlob(value);
    }

    const replaced = value
      .replace(TXID_PATTERN, (match) => this.replaceTxid(match))
      .replace(ADDRESS_PATTERN, (match) => this.replaceAddress(match));

    if (replaced !== value) {
      return replaced;
    }

    if (COINS_PATTERN.test(value)) {
      return value.replace(/(^|,)(\d+)/g, (_match, sep, amount) => sep + this.scale(amount));
    }

    return value;
  }

  // A memo is ':'-separated: its action stays, as does the asset after it; numbers are ranked like
  // amounts (limits, streaming settings), and the affiliates' fees among the fees (bps); addresses and txids are replaced; any
  // other name (a THORName, an affiliate, an aggregator code) becomes a placeholder.
  // https://dev.thorchain.org/concepts/memos.html
  private anonymiseMemo(memo: string): string {
    const fees = feeField(memo);
    return memo
      .split(":")
      .map((part, i) => {
        if (i === 0 || part === "") {
          return part;
        }

        if (i === fees && part.split("/").every((piece) => /^\d+$/.test(piece))) {
          return part
            .split("/")
            .map((piece) => this.bps(piece))
            .join("/");
        }

        if (part.split("/").every((piece) => NUMBER.test(piece))) {
          return part
            .split("/")
            .map((piece) => this.scale(piece))
            .join("/");
        }

        const replaced = part
          .replace(TXID_PATTERN, (match) => this.replaceTxid(match))
          .replace(ADDRESS_PATTERN, (match) => this.replaceAddress(match));

        if (replaced !== part || i === 1 || MEMO_ASSET.test(part)) {
          return replaced;
        }

        return part
          .split("/")
          .map((name) => this.replaceName(name))
          .join("/");
      })
      .join(":");
  }

  // A name that is not an address (a THORName, an affiliate code) becomes name1, name2, …
  private replaceName(name: string): string {
    if (!name) {
      return name;
    }

    const replaced = name.replace(ADDRESS_PATTERN, (match) => this.replaceAddress(match));

    if (replaced !== name) {
      return replaced;
    }

    if (!this.names.has(name)) {
      this.names.set(name, `name${this.names.size + 1}`);
    }

    return this.names.get(name)!;
  }

  private replaceBlob(blob: string): string {
    if (!this.blobs.has(blob)) {
      this.blobs.set(blob, `anon-blob-${this.blobs.size + 1}`);
    }

    return this.blobs.get(blob)!;
  }

  // A fee in basis points, ranked among the case's fees (feeBps)
  private bps(fee: string): string {
    if (BigInt(fee) === 0n) {
      return fee;
    }
    if (this.collecting) {
      this.feeBps.add(BigInt(fee));
      return fee;
    }
    return this.ranks.get(`bps:${BigInt(fee)}`)!;
  }

  // An amount's rank (see the top of the file). Zero stays zero and the sign is kept.
  private scale(amount: string): string {
    const sign = amount.startsWith("-") ? "-" : "";
    const magnitude = amount.replace(/^-/, "");
    const isDecimal = magnitude.includes(".");
    // 1.50 and 1.5 are the same amount
    const key = isDecimal ? `d:${magnitude.replace(/0+$/, "").replace(/\.$/, ".0")}` : BigInt(magnitude).toString();

    if (Number(magnitude) === 0) {
      return amount;
    }

    if (this.collecting) {
      if (isDecimal) {
        this.decimals.add(key.slice(2));
      } else {
        this.integers.add(BigInt(key));
      }

      return amount;
    }

    return sign + this.ranks.get(key)!;
  }

  private replaceTxid(txid: string): string {
    if (/^(0x)?0+$/.test(txid)) {
      return txid;
    }

    const key = txid.toLowerCase().replace(/^0x/, "");

    if (!this.txids.has(key)) {
      this.txids.set(key, (this.txids.size + 1).toString(16).toUpperCase().padStart(64, "A"));
    }

    return (txid.startsWith("0x") ? "0x" : "") + this.txids.get(key)!;
  }

  private replaceAddress(address: string): string {
    if (CONTRACT_ADDRESS_PATTERN.test(address)) {
      return address;
    }

    const key = address.toLowerCase();

    if (!this.addresses.has(key)) {
      const prefix = key.startsWith("0x") ? "0x" : (key.match(/^[a-z]+1/)?.[0] ?? address[0]);
      this.addresses.set(key, `${prefix}-anon-wallet-${this.addresses.size + 1}`);
    }

    return this.addresses.get(key)!;
  }
}

// A placeholder claim-list entry: it sorts before every real asset (a chain's name is letters, and '.' comes first)
const PLACEHOLDER_ASSET = "A.ANON";

// A TCY claim's data holds every claim-list entry, savers position, loan and synth of the claiming address: against
// the public claim list, that set of assets and the order of their amounts can find the address. Only the entries
// the action paid (those of its amount) are kept, with their savers position, loan (its opens too) or synth. Which entry pays the
// native fee depends on the others (isFirstEntry): when it isn't one the action paid, placeholder entries take the
// others' place.
export function trimTcyClaim<T>(input: T): T {
  const bundle = input as any;
  const data: TcyClaimData | undefined = bundle?.tcyClaim;

  if (!data || typeof data !== "object") {
    return input;
  }

  // The TCY the action paid, as the mapper reads it: its output's coin (none when the data is not a claim's: then no
  // entry is kept)
  const amount: string = bundle.data?.type === "tcy_claim" ? (bundle.data.out?.[0]?.coins?.[0]?.amount ?? "") : "";
  const claims = (data.claims ?? []).filter((claim) => amount !== "" && claim.amount === amount);
  const assets = new Set(claims.map((claim) => claim.asset.toUpperCase()));
  const paid = (asset: string) => assets.has(asset.toUpperCase());
  const paidSynth = (synth: string) => [...assets].some((asset) => asset.replace(".", "/") === synth.toUpperCase());

  const openLoans = data.openLoans?.filter((loan) => paid(loan.collateralAsset));

  if (!isFirstEntry(data, amount)) {
    // Each placeholder sorts before the kept entries and has an amount of its own; two when none of them pays
    const other = (BigInt(amount || "0") + 1n).toString();
    claims.unshift(
      ...(claims.some((claim) => BigInt(claim.amount) > 0n) ? [other] : [other, (BigInt(other) + 1n).toString()]).map(
        (value, i) => ({
          asset: `${PLACEHOLDER_ASSET}-${i + 1}`,
          amount: value,
        }),
      ),
    );
  }

  return {
    ...bundle,
    tcyClaim: {
      claims,
      savers: (data.savers ?? []).filter((saver) => paid(saver.asset)),
      loans: (data.loans ?? []).filter((loan) => paid(loan.collateralAsset)),
      ...(data.synths ? { synths: data.synths.filter((synth) => paidSynth(synth.asset)) } : {}),
      ...(openLoans ? { openLoans } : {}),
    },
    ...(openLoans && bundle.loanOpenUsdPrices
      ? {
          loanOpenUsdPrices: Object.fromEntries(
            Object.entries(bundle.loanOpenUsdPrices).filter(([txid]) =>
              openLoans.some((loan) => loan.opens.some((open) => open.txid === txid)),
            ),
          ),
        }
      : {}),
  };
}

// Every token (a run of letters and digits, at least 4 long) in a value's strings and numbers
export function getTokens(value: any, tokens = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    value.forEach((item) => getTokens(item, tokens));
  } else if (value !== null && typeof value === "object") {
    // A Cosmos event attribute's key is a field name, like a JSON key: only its value counts
    const isAttribute = typeof value.key === "string" && "value" in value && Object.keys(value).length === 2;
    (isAttribute ? [value.value] : Object.values(value)).forEach((item) => getTokens(item, tokens));
  } else if (typeof value === "string" || typeof value === "number") {
    String(value)
      .split(/[^A-Za-z0-9]+/)
      .filter((token) => token.length >= 4 && !/^0+$/.test(token))
      .forEach((token) => tokens.add(token.toLowerCase()));
  }

  return tokens;
}

// The original's tokens still in the anonymised copy, other than those already public (in the repo's
// code, docs and cases: asset names, action types, shared contracts). Anything here could identify the
// original transaction, so a case with any is not written.
export function findSurvivors(original: any, anonymised: any, publicTokens: Set<string>): string[] {
  const after = getTokens(anonymised);
  return [...getTokens(original)].filter((token) => after.has(token) && !publicTokens.has(token)).sort();
}
