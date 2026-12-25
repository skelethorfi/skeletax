# Asset names

Midgard writes assets as `CHAIN<separator>ASSET`. The separator tells where
the asset lives:

| Midgard                                    | Kind                                                                                                                               | Lives on                | Exported currency                                              | Blockchain column |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | -------------------------------------------------------------- | ----------------- |
| `BTC.BTC`                                  | L1 asset                                                                                                                           | its own chain (Bitcoin) | `BTC`                                                          | `BTC`             |
| `THOR.RUNE`, `THOR.RUJI`                   | native THORChain token                                                                                                             | THORChain               | `RUNE`, `RUJI`                                                 | `THORChain`       |
| `BTC/BTC`                                  | synth                                                                                                                              | THORChain               | `ThorSynth.BTC.BTC`                                            | `THORChain`       |
| `BTC~BTC`                                  | trade asset                                                                                                                        | THORChain               | `BTC` (the L1 asset's name)                                    | `THORChain`       |
| `BTC-BTC`, `ETH-USDC-0X…`                  | secured asset                                                                                                                      | THORChain               | `BTC`, `USDC` (the L1 asset's name)                            | `THORChain`       |
| `X/RUJI`                                   | Cosmos denom on THORChain (`x/ruji`), not a synth                                                                                  | THORChain               | `RUJI`                                                         | `THORChain`       |
| `X/BRUNE`                                  | Rujira's bonded RUNE (`x/brune`; `rujira.md`)                                                                                      | THORChain               | `Rujira.BRUNE`                                                 | `THORChain`       |
| `X/SRUJI`, `X/YBRUNE`, `X/STCY`, `X/SNAMI` | Rujira liquid staking receipt token (`x/staking-x/ruji`, `x/staking-x/brune`, `x/staking-tcy`, `x/staking-thor.nami`; `rujira.md`) | THORChain               | `Rujira.SRUJI`, `Rujira.YBRUNE`, `Rujira.STCY`, `Rujira.SNAMI` | `THORChain`       |
| `X/GHOST-VAULT/BTC-BTC`                    | share of a Rujira lending vault                                                                                                    | THORChain               | `RujiraLend.BTC.BTC`                                           | `THORChain`       |
| `X/BOW-XYK-X/RUJI-ETH-USDC-0X…`            | share of a Rujira pool (BOW)                                                                                                       | THORChain               | `RujiraLP.THOR.RUJI.ETH.USDC`                                  | `THORChain`       |
| `X/NAMI-INDEX-…-RCPT`                      | any other Cosmos denom made of several parts                                                                                       | THORChain               | `X.NAMI-INDEX-…-RCPT`                                          | `THORChain`       |

On Maya Protocol the synth prefix is `Maya` (`MayaSynth.BTC.BTC`) and the
blockchain is Maya Protocol's (`maya.md`).

Every row follows the Blockchain column above, whatever its type: swaps, fees,
liquidity deposits and withdrawals, and sends alike. A protocol's own chain is
always Summ's name for it (`THORChain`, `Mayachain`), never Midgard's chain id
(`THOR`, `MAYA`); an L1 chain keeps Midgard's id (`BTC`, `KUJI`).

Why:

- Summ lists THORChain as `THORChain` (integration id `thorchain`). A test
  upload of four otherwise identical rows into a THORChain wallet attached
  `THORChain`, `thorchain` and a blank column to the `thorchain` chain (a
  blank one is inferred from the wallet), and gave the `THOR` row no chain
  at all. So `THOR` is worse than leaving the column blank. The row's
  amounts and prices are unaffected; the chain is what Summ's transfer
  matching and per-chain views use.
- A synth is pool-backed exposure to another chain's asset, a different
  holding from that asset and held on a different chain. If both export as
  `BTC`, Summ mixes their balances and cost bases. The prefix says where it
  lives; `<chain>.<asset>` says what it gives exposure to. It is the same
  `<prefix>.<chain>.<asset>` shape as liquidity tokens (`ThorLP.BTC.BTC`) and
  savers tokens (`ThorSavers.BTC.BTC`, `savers.md`). No `/`: a slash in a
  currency breaks Summ's ledger view.
- Trade and secured assets are the L1 asset held 1:1 on THORChain, like a
  bridged token on another chain, so they keep the L1 asset's name with
  THORChain as the blockchain. A trade account deposit or withdrawal
  (Midgard `trade`) is exported as a bridge (`trade.md`); a swap into or
  out of them is still exported as a swap, and exporting that as a bridge
  (not a disposal) is an open item.
- Native THORChain tokens use their ticker, as Summ prices them: `RUNE`,
  `TCY`, `RUJI`. `x/ruji` in contract actions is the same token as
  `THOR.RUJI`.
- Rujira's tokens that Summ's catalogue lacks are `Rujira.<SYMBOL>`: bRUNE,
  ybRUNE, sRUJI, sTCY and sNAMI. Summ matches a CSV currency to its catalogue
  by symbol, and its `BRUNE` is an unrelated token (BitRunes), whose market
  price it would use wherever a row gives none (a send, a balance at the end of
  a year). A symbol it does not know stays its own currency, valued only by the
  rows' prices, as `ThorLP.*` and `ThorSynth.*` are; the prefix keeps it so
  if Summ ever lists another token under that symbol. RUJI keeps its ticker:
  Summ lists the real token. Every other `x/<name>` is `Rujira.<NAME>`, also one
  that does not exist yet: a contract chooses the name freely, so `x/usdc` must
  not become `USDC`. Should THORChain one day list one of them as a native
  asset (Midgard's `THOR.BRUNE`, as `x/ruji` became `THOR.RUJI`), it keeps the
  same name, so a holding never splits. (Today Midgard has no such asset; a
  token not listed above is added to `RUJIRA_TOKENS` when it happens.)
- Midgard lists a send of a liquid staking receipt token by its denom
  (`X/STAKING-X/RUJI`). It gets the name its bond gives it (`Rujira.SRUJI`), so
  a bond and a later send are one holding.
- A share of a Rujira lending vault (`x/ghost-vault/<asset>`) or pool
  (`x/bow-xyk-<asset>-<asset>`) is named by what it is a share of, in the
  shape of `ThorLP.BTC.BTC`: `RujiraLend.BTC.BTC`,
  `RujiraLP.THOR.RUJI.ETH.USDC`. THORChain's own assets are `THOR.<ticker>`.
  A token's contract address is left out, as for a secured asset; the
  description has it. BOW is the only Rujira liquidity that gives the wallet a
  token. Its successor, a concentrated range (CCL), is an entry in the FIN
  contract under the wallet's address, so it has no denom to name.
- Any other Cosmos denom made of several parts is named by the whole denom,
  with `.` for each `/`: an index token (`x/nami-index-…-rcpt`), a token named
  by its creator (`x/thor1…/name`), a pool of another kind (`x/bow-…`). Read
  as an asset, each would give one of its parts: an index token would be
  `NAMI`, the name of a real token. The symbol in the on-chain metadata is no
  better: two index tokens are both `RJI`. The name is long, but no two tokens
  on the chain share it.
- A name is permanent once exported, also a long one: a nicer name later would
  split every open holding. A new kind of token gets its short name before it
  is first exported, or keeps the whole denom.
- Midgard has no pool for a denom made of several parts, so such a row carries
  no price of its own (`prices.md`).
- Descriptions keep Midgard's notation (`BTC/BTC`, `BTC~BTC`, `ETH-USDC`).

## Config

Trade and secured assets can be prefixed instead, per kind, in the config:

```toml
[assets]
prefixSecuredAssets = true   # ETH-USDC → ThorSecured.ETH.USDC (default false: USDC)
prefixTradeAssets = true     # BTC~BTC  → ThorTrade.BTC.BTC   (default false: BTC)
```

Both are optional; a config without `[assets]` exports L1 names. Synths are
always prefixed. On Maya the prefix is `Maya` (`MayaSecured.BTC.BTC`).

Summ does not recognise the synth names, so their value comes from the CSV's
reference price columns: every row Midgard prices carries one (`prices.md`).

## History

- Before April 2026 a synth was exported as its ticker (`BTC`).
- April 2026 to October 2026: a synth was `BTC.BTC`, which reads like L1 BTC;
  trade and secured assets had the L1 chain as their blockchain; `x/ruji` was
  `X.RUJI`.
- Before April 2026 every THORChain row had `THOR` as its blockchain.
- April 2026 to October 2026: most rows had `THORChain`, but liquidity
  deposit and withdrawal rows and sends kept Midgard's chain id
  (`THOR`, `MAYA`) for a protocol-native asset, so Summ gave them no chain.
  Maya Protocol's other rows had `MayaProtocol`; all now have `Mayachain`
  (`maya.md`).

- Before December 2026 bRUNE, ybRUNE and sRUJI were exported as `BRUNE`,
  `YBRUNE` and `SRUJI`.
- Until December 2026 a Cosmos denom made of several parts was exported as one
  of them (`STAKING`, `BOW`, `GHOST`, `NAMI`), also a send of ybRUNE or sRUJI
  (`STAKING`). A liquid bond of TCY or NAMI was not exported.

A holding open when its name changes splits into two balances in Summ (the
old name goes negative). Check positions open across a re-export.

## Tests

`test/MidgardUtils.assets.test.ts`.
