# Reference prices

Summ's advanced CSV has two optional columns, `Reference Price Per Unit` and
`Reference Price Currency` (`src/export/summ/csv/SummRow.ts`). When they are
filled, Summ values the row's base currency at that price instead of its own
market price. Only fiat currencies count (the exporter writes `USD`); a
crypto symbol is ignored.

A reference price moves every figure the row feeds: the proceeds of a
disposal, the cost base of an acquisition, and the value of income. So the
rule is the same as for amounts (`activity.md`): a price is either observed
by a source or derived from observed prices by a stated rule. When there is
neither, the columns stay blank and Summ uses its own market price, or none.
The exporter never guesses a price.

## The option

`referencePrices` in the config:

| Value             | Rows that carry a reference price                                                                                                                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"all"` (default) | every row whose asset has a price below, and position tokens. A run fetches the prices it needs                                                                                                                              |
| `"swaps"`         | as before October 2026: swaps (each side at Midgard's `inPriceUSD` / `outPriceUSD`), a liquid bond of bRUNE (RUNE's price, `rujira.md`) and a TCY distribution (the RUNE price the TCY API gives). No other price is fetched |

`"all"` is the default because it is the more accurate: each row is valued
at Midgard's price for the action's own 5 minutes, every leg of an action from
the same source (but a frozen pool's coin, below), so an LP or savers add or withdrawal creates no gain or loss
from pricing alone; Summ's own prices are hourly or coarser. It became the
default in October 2026 (until then `"swaps"`). A store made before then has no
price records, so an `--offline` or `--replay` run of an earlier run stops on
the first missing price, with a message saying what to do: set
`referencePrices = "swaps"` to reproduce such a run's rows, or (offline) run
online once to fetch the prices. The same message stops an `--offline` run on
a store from before a frozen pool's coin had a price (Frozen pools): run online
once, or `--replay` the earlier run. Row IDs are the same under either value
(`periods.md`): the price is not part of the ID.

## Prices by asset

Every price is USD at the 5-minute Midgard bucket holding the activity's time:
the value Midgard records for the end of that bucket, so at most five minutes
after the action. A frozen pool's coin is the one exception (Frozen pools).

| Asset                                                                                  | Price                                                                                                                                                                                                                                                                                                                     | Basis                                                                                                                                  |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| A swap's sent and received asset                                                       | Midgard's `inPriceUSD` / `outPriceUSD` of the swap (unchanged)                                                                                                                                                                                                                                                            | observed at the swap                                                                                                                   |
| A token an aggregator delivered (`activity.md`, Aggregator payouts)                    | the sent asset's `inPriceUSD` × the amount swapped ÷ the amount delivered. The swap has no price of its own for it, and this makes proceeds equal cost base. Midgard is not asked for a pool price                                                                                                                        | derived from observed                                                                                                                  |
| RUNE (`THOR.RUNE`), on THORChain and Maya                                              | THORChain Midgard `/v2/history/rune`, `runePriceUSD`                                                                                                                                                                                                                                                                      | observed                                                                                                                               |
| CACAO (`MAYA.CACAO`)                                                                   | Maya Midgard `/v2/history/cacao`, `cacaoPriceUSD`                                                                                                                                                                                                                                                                         | observed                                                                                                                               |
| A pool asset: an L1 coin or token (`BTC.BTC`, `ETH.USDC-0X…`), `THOR.TCY`, `MAYA.MAYA` | the protocol's own Midgard `/v2/history/depths/{pool}`, `assetPriceUSD`: the pool's price from its depths at the end of the bucket, in USD by the deepest USD pools. A frozen pool gives its coin's dated market price instead (Frozen pools). Maya's `assetPriceUSD` is already in USD (the decimals check in `maya.md`) | observed                                                                                                                               |
| Synth (`BTC/BTC`), trade asset (`BTC~BTC`), secured asset (`BTC-BTC`)                  | the pool price of the L1 asset (`BTC.BTC`)                                                                                                                                                                                                                                                                                | assumed: each is a claim on the pool's asset (a synth is priced by its pool; trade and secured assets redeem 1:1), so it has its price |
| RUJI as a denom (`x/ruji`)                                                             | the pool `THOR.RUJI`                                                                                                                                                                                                                                                                                                      | observed                                                                                                                               |
| Any other `x/` denom but bRUNE (`x/staking-x/ruji`, a new `x/<name>`)                  | none: blank, and no pool is asked. A contract chooses the name freely, so `x/tcy` need not be `THOR.TCY`                                                                                                                                                                                                                  | —                                                                                                                                      |
| bRUNE (`x/brune`)                                                                      | RUNE's price at the bucket (`midgard-rune-price`): bRUNE is minted for one RUNE (bRUNE, below). Midgard has no `THOR.BRUNE` pool, so none is asked                                                                                                                                                                        | assumed 1 RUNE                                                                                                                         |
| Any other asset with no pool (e.g. BEP2 RUNE `BNB.RUNE-B1A`, `GAIA.KUJI`)              | none: blank. Midgard is still asked once per bucket, and its `Unknown pool` answer is stored                                                                                                                                                                                                                              | —                                                                                                                                      |
| A position token (`ThorLP.*`, `ThorSavers.*`, `MayaLP.*`, RUNEPool, merge shares)      | derived per unit, below                                                                                                                                                                                                                                                                                                   | derived from observed prices                                                                                                           |

A pool that did not exist yet at that time gives `assetPriceUSD` `0`, a bucket
before Midgard's history starts gives `NaN`, and a pool Midgard does not know
gives `400 Unknown pool`; each means no price. Any other error (a 5xx, a
timeout) stops the run as for any source, and nothing is stored.

### Frozen pools

A pool's price moves only when it is swapped. While its chain is halted, or
trading is halted, nothing swaps it, and Midgard keeps reporting the last
price in RUNE at RUNE's current USD price. After THORChain halted Terra in May
2022, the LUNA pool kept its pre-crash price while LUNA itself had fallen to
almost nothing: a withdrawal from that pool would have been valued at its
pre-crash value.

So a pool's own price counts only if the pool was swapped at least once in the 24
hours before the bucket and at least once in the 24 hours after it (Midgard
`/v2/history/swaps?pool=<pool>`, each window's `totalCount`, which counts
every swap that moves the pool's price: to and from RUNE, synth mints and
burns, trade and secured assets). A pool with none on either side is frozen,
and its coin's dated market price is used instead (below). RUNE's and CACAO's
prices come from the deepest USD pools and are not checked.

**The dated market price** is DefiLlama's (`/prices/historical`, no key,
by the coin's CoinGecko id) for the coin, at the end of the bucket like
the pool's price, taken from the nearest price within 4 hours either side. It
is observed, but on other markets than the pool. It values every row of the
pool's asset, on THORChain and Maya: a send, a fee, what a refund kept, and
its synths, trade and secured assets, assumed to be worth the coin as they are
for any pool. So it also values the position tokens: a withdrawal from a halted pool
gives up its LP token for the RUNE at RUNE's price plus the other asset at its
market price. Without it the token's disposal would have no proceeds, and
its whole cost base would be a loss.

- Only a pool in the table in `src/sources/defillama/DefiLlamaService.ts` has a
  coin: the chains' own coins, and Terra's two (`TERRA.LUNA` is `terra-luna`
  and `TERRA.UST` is `terrausd`, the original chain's coins, now LUNC and
  USTC). A frozen token pool has none.
- A frozen pool with no coin there, or a coin with no price near that time, has
  no price: its rows, and the position tokens valued from it, stay blank. A
  price once stored is kept if a later fetch finds none.
- A pool that is not frozen never takes this price, nor does one Midgard has no
  price for.
- The request names a coin and a time, never an address or a txid.
- It was added in December 2026; until then a frozen pool's rows were blank. A
  `--replay` of a run that read no dated price leaves them blank, as that run
  did.

Both sides are needed. Once a halt starts nothing swaps the pool, so the day
after is empty from the first bucket of the halt on; late in a long halt the
day before is empty too. A window of the day before alone would keep the
stale price for the whole first day of a halt. A pause shorter than a day,
with swaps on both sides, is not caught: the price is stale for those hours
(LUNA's pool had such a gap on 2022-05-10, before the halt from 2022-05-11).
Until the day after has ended (an action in the last 24 hours), the pool is
judged on the day before, and the record is fetched again on later runs: a
halt that began earlier that day keeps its stale price until a run after the
day has passed.

The trade-off: a pool swapped less than once a day on either side loses its
own price too, although that price still follows RUNE's. A coin then has its
dated market price. For a token, Summ uses its own market price for the row,
or values it at zero when it has none (a THORChain-native token). At zero an acquisition gets no cost
base, so a later disposal shows too large a gain, and a disposal gets no
proceeds, so it shows a loss: such rows need a price by hand.

### Position tokens

A position token's value is what went into the position or came out of it,
each asset at its price at that time:

- **Receive LP token** (an add): the deposits, Σ amount × price, divided by
  the position units received.
- **Return LP token** (a withdrawal): the assets paid out, Σ amount × price,
  divided by the position units given up.
- **TCY claim of a savers position** (`thorfi-collapse.md`): the TCY
  received, at `THOR.TCY`'s pool price, divided by the units given up.
- RUNEPool and Rujira merge positions follow the same rule (RUNE, or the coin
  merged).
- **A synth given up in a TCY claim** (`thorfi-collapse.md`, Synths) follows it
  too: the TCY received, at its pool price, divided by the synth units. The
  synth was frozen, so its pool's price no longer says what it was worth; the
  TCY paid for it is the proceeds.

**A TCY claim of a loan** (`loans.md`, Loans open at the ThorFi collapse) has
three prices of its own for the collateral, none of them its market price at the
claim:

- the `CollateralWithdrawal`: what the collateral was worth when it was
  deposited, Σ amount sent × price at each loan open's own bucket, divided by
  the collateral;
- the `LoanRepayment`: what the claim counted it at, (the TCY amount + the debt
  in TOR) ÷ the collateral sent, one US dollar for each TCY and TOR;
- the `BridgeTradeOut`: that price × TCY's pool price, so that the collateral
  traded is worth what the TCY was.

If any of those assets has no price, or the action is not `success`, a position
token's row has none. Each side is valued at its own price.

**A Maya liquidity-auction position** (`maya.md`) is valued by its
`AddLiquidity` rows, each at the price of its own time, divided by the units:

- each deposit found, at RUNE's price when it was sent (its own bucket, not the
  auction's end);
- with `mayaLiquidityAuction = "income"`, also what the auction supplied, at the
  auction's end, as that income is part of the cost.

The token has no price when the deposits were not found (BTC, ETH, USDT and
USDC, or RUNE sent from a wallet not in the run), when the position's side is
less than the deposits (what it cost is then not known), or when any of the
prices is missing. In the first two cases the action's enter-by-hand note says
what to value it at: the deposits that stayed in the position, when they were
sent, plus, with `"income"`, what the auction supplied. A missing price gives no note, as for any
position. A replay of a run from before these prices leaves the token blank
when a deposit is outside the run's periods, as that run did.

The token has one USD price, at the auction's end, while its deposits were
weeks earlier: in another currency its cost base differs from the deposits'
value by the exchange rate's move between the two dates. The deposit rows carry RUNE's price at their own time, and the rows at the
auction's end are priced like any other: CACAO income at CACAO's price.

### bRUNE

Summ cannot price `Rujira.BRUNE` (`assets.md`) and Midgard has no pool for it,
so a bRUNE row without a price would be valued at nothing. The `rujira-brune`
contract mints bRUNE for one RUNE, so under `"all"` every bRUNE leg takes
RUNE's USD price at its bucket: a liquid bond (as before), an account bond and
a send. The price is kept in a bundle's `usdPrices` under the key `THOR.BRUNE`.
As Midgard has no such pool it is only a label, not a currency (the CSV's is
`Rujira.BRUNE`).

A FIN sale of bRUNE for an asset with a price (RUNE) takes the trade's own
rate instead: what came in, valued, per bRUNE sent. Valuing bRUNE at 1 RUNE
against the RUNE received at its price would part proceeds from the cost base
by FIN's spread. A FIN buy of bRUNE with RUNE is valued from the RUNE side.

`"swaps"` is as before: only a liquid bond carries a price.

This is an approximation, and FIN's price is not used for it. Rujira's API has
the bRUNE/RUNE pair's 5-minute candles, but they are not a market value: on a
thin book the last trade stands until the next one, and was 10000 RUNE for
about 18 hours in February 2026, 1.05 to 1.09 for weeks, and absent for 21
days from late August (only daily candles exist then). Outside those, FIN's
closes were within a few percent of 1, so RUNE's price is the stand-in.

### Rows without a price

- Rows whose asset has no price (above), or whose pool was frozen (no swap in
  the day before the bucket or the day after) with no dated market price for its
  coin, stay blank.
- A row that already has a price keeps it (a swap's own price is used over
  the pool's).
- `"swaps"` never takes a price from `usdPrices`, even when a bundle carries
  them (a golden case fetched by the fixture tool does). A loan's TCY claim is
  the exception: its rows are made from its prices. A run with `"swaps"`
  fetches none, so there it is a `Receive` (`loans.md`).

## Fetching and the store

With `referencePrices = "all"` (the default), a run interprets each bundle before export,
collects the assets of its legs, and fetches each asset's price once per
bucket. Only bundles that can give rows are priced: one listing of each
action (the first wallet's, as `dedupeBundles` keeps), dated inside the run's
`fromDate`–`toDate` with a day's margin either side for the time zone.
The deposits of a Maya liquidity auction whose end is inside them are priced
whatever their date, as the LP token's value needs them.
So in a run's `all.csv`, which holds every row whatever its date
(`periods.md`), a row more than a day outside the periods has no price under `"all"`, and
two runs over different periods can differ in those rows (`run-diff.md`
reports it). The period files, the ones uploaded, are not affected.
Requests are throttled to one a second to each host (`snapshots.md`, Run modes), so a first run over several years
takes a while; later runs read the store. The bundle carries them as `usdPrices` (key: `THOR.RUNE`,
`MAYA.CACAO`, or the pool, e.g. `BTC.BTC`; value: the USD price); only keys
that have a price are kept. `frozenPools` lists those of them whose price is a
frozen pool's dated market price. An auction's deposits are priced as the
sends they are; attached to the auction's bundle, their prices go with them as
`inboundUsdPrices`, one entry per inbound. The loan opens behind a TCY claim are
priced too, each at its own bucket, whatever their date (`loanOpenUsdPrices`, by the
open's txid). The interpreter's activity gets them as `prices`
(`activity.md`), with their source: `midgard:history.rune`,
`maya-midgard:history.cacao`, `<midgard>:history.depths` or
`defillama:prices.historical`.

Each price is a store record (`snapshots.md`):

| Record                                          | Key                                                                                                                                    |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `midgard-rune-price` (exists)                   | the bucket's start (Unix seconds)                                                                                                      |
| `maya-midgard-cacao-price`                      | the bucket's start                                                                                                                     |
| `midgard-pool-price`, `maya-midgard-pool-price` | `<pool>.<bucket start>`                                                                                                                |
| `midgard-pool-swaps`, `maya-midgard-pool-swaps` | `<pool>.<bucket start>`: the pool's swaps in the 24 hours before the bucket and after it (fetched again until the day after has ended) |
| `defillama-price`                               | `<coin>.<bucket end>`: a frozen pool's coin's dated market price, or none (fetched again until 4 hours after that time)                |

A bucket still open when fetched has a partial price: it is stored as not
final and fetched again on the next run, however long after (a bucket or
window always ends, so unlike a pending tx it is never stuck after
`pendingStuckDays`). The same holds for a swap count whose day after has not
ended. A dated market price is settled by its first final answer: if that is
none, an earlier price is still the one used (`snapshots.md`), and it is not
fetched again. A pool with no price (`0`, or
unknown) is stored too, so a replay does not ask again. With `--offline`, a
price not in the store is an error, like any other cache miss. Midgard's
history endpoints take times, not heights.

A golden case carries the prices in `input.json` as `usdPrices` (and
`frozenPools` and `inboundUsdPrices`), and its
`treatment` sets `referencePrices: "all"` (`fixtures.md`). The fixture tool
fetches them for every case it adds, except `inboundUsdPrices`: it attaches no
auction deposits, so both are added by hand.

## Summ sync

Summ sync sets the reference price of managed rows already in Summ, and of
the leg of Summ's own import matched to a categorised row of a swap, and keeps
a record of the USD price each leg holds, since Summ does not (`summ-sync.md`,
Prices). Other categorised rows' legs keep Summ's market price, as does an
import's fee leg. A sell whose quote Summ cannot price has its buy leg set to the sell's value,
so proceeds and cost base stay equal; a sell whose quote has a market price holds its
price edit until a test shows what upload produces. This moves the disposal's proceeds and
the acquisition's cost base, from the observed swap price; the local value is Summ's conversion.

## Open

- Reference prices on every row are the chosen treatment and the default.

## Tests

- `test/cases/prices/`: a symmetric and an asymmetric LP add, a savers add
  and withdrawal, a swap, and a Rujira liquid bond (a RUJI sell: RUJI's
  price, not RUNE's), and a withdrawal from each of Terra's halted pools (the
  other asset at its dated market price), from public transactions, mapped with
  `referencePrices = "all"`.
- `test/Prices.test.ts`: which pool or index an asset is priced from (an
  `ibc/…` denom, or an `x/…` one but `x/ruji` and `x/brune`, is none); no token
  price for an action that is not `success`; the
  frozen-pool check (no swap in the day before or after: the coin's dated
  market price, or none; only a priced pool is checked, and only a frozen one
  asks for a market price; a replay of a run from before them has none); the stored records (open bucket fetched again, unknown pool stored as no
  price, offline read and miss, CACAO from Maya's history); a bundle's prices
  without the zero ones; an unpriced position; that
  a run prices only bundles inside its periods, once per action; that `"all"`
  is the default; and that `"swaps"` fetches no price and fills nothing new,
  even for a bundle that carries prices.
