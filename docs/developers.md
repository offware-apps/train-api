# Build on train-api

train-api publishes, every day, which trains a rail-pass holder can take: MAX JEUNE and MAX
SENIOR on SNCF, and Interrail on nine European operators. It is plain JSON on GitHub
Pages, so anyone can use it, from a browser or a server, for free:

- **No key, no sign-up, no rate limit of ours.** All public data stays public.
- **CORS is open.** GitHub Pages answers every origin with `Access-Control-Allow-Origin: *`,
  so a web page on any site can `fetch` it directly.
- **Stable.** Everything under `/v1/` follows the [promise below](#stability).
- **Machine-readable.** [`openapi.yaml`](openapi.yaml) (OpenAPI 3.1, JSON Schema 2020-12)
  describes every file. Load it in Swagger UI, Postman or a code generator.

Base URL: `https://offware-apps.github.io/train-api/v1`

## Quick start

```sh
# What is published, how fresh, which passes per operator
curl -s https://offware-apps.github.io/train-api/v1/index.json

# Station ids for one operator
curl -s https://offware-apps.github.io/train-api/v1/sncf/stations.json

# Every MAX JEUNE train leaving Paris in the next ~30 days
curl -s https://offware-apps.github.io/train-api/v1/sncf/max-jeune/from/paris-intramuros.json
```

Ready-to-run search, no dependencies:

```sh
node examples/search.mjs sncf max-jeune paris-intramuros lyon-intramuros 2026-10-20
python3 examples/search.py renfe interrail madrid-puerta-de-atocha-almudena-grandes zaragoza-delicias 2026-10-20
```

## Endpoints

| Path | Content |
|------|---------|
| `index.json` | build time (`updatedAt`), and per operator: `source` with its licence, `dates` covered, `stationCount`, and each pass with `seatKnown`, `bookingUrl`, `note`, `trainCount` |
| `<operator>/stations.json` | `[{ "id": "paris-intramuros", "name": "PARIS (intramuros)" }]`, sorted by name |
| `<operator>/<pass>/from/<stationId>.json` | the trains bookable with the pass that leave one station ([compact](#compact-snapshot)) |
| `<operator>/<pass>/all.json` | every train bookable with the pass ([compact](#compact-snapshot)); several MB for the large feeds |

The supported feeds are `sncf`, `renfe`, `nl`, `de`, `it`, `ch`, `no`, `fi`, `ie`, `gb` and `se`.
The passes are
`max-jeune` and `max-senior` (SNCF only), `interrail` (all). Read both lists from
`index.json` rather than hard-coding them: operators and passes get added.

A path that doesn't exist returns **404** with an HTML body. For `from/<stationId>.json`
that just means no train leaving that station is bookable with that pass in the window.

### Search by origin, destination and date

1. Look the two stations up in `<operator>/stations.json` (by `id` or by `name`).
2. Fetch `<operator>/<pass>/from/<originId>.json`.
3. Expand it and keep the rows whose `destination` equals the destination's `name` and
   whose `date` is the day you want.

Each row is one train between two of its stops, so a train Paris → Lyon → Marseille shows
up as Paris → Lyon, Paris → Marseille and Lyon → Marseille. Trips that change trains, or
change operators, aren't joined.

### Trip bundles (`/v2/`, preview)

To search across changes and operators on the client, offline included, download one
bundle per operator from `/v2/` instead: each train's run once with every stop, the
stations' coordinates, and each file's size in `/v2/index.json`. The format is in
[format.md](format.md#trip-bundles-v2-preview); it may still change until announced stable.

## Compact snapshot

Timetable files store each service once with a bitmask of the dates it runs on:

```json
{
  "v": 1,
  "dates": ["2026-10-05", "2026-10-06", "2026-10-07"],
  "stations": ["PARIS (intramuros)", "LYON (intramuros)"],
  "axes": ["SUD EST"],
  "trains": [[0, 1, "08:00", "10:00", "6601", 0, "5"]]
}
```

A train is `[originIdx, destinationIdx, depart, arrive, trainNo, axeIdx, dateMask]`:

- `originIdx`, `destinationIdx` point into this file's `stations`; `axeIdx` into its
  `axes` (the SNCF axe, or a train family such as `AVE`, `ICE`, `Intercity`), `-1` for none.
- `dateMask` is hex. Hex digit `j` holds dates `4j` to `4j+3` of this file's `dates`, low bit
  first. Above, `"5"` = binary `0101`: the train runs on `dates[0]` and `dates[2]`.
- `dates`, `stations` and `axes` belong to each file; don't reuse indexes across files.

Expand it to one row per train per date:

```js
function decodeCompact(c) {
  const rows = [];
  for (const [o, d, depart, arrive, trainNo, axe, mask, arrivalDays] of c.trains) {
    for (let j = 0; j < mask.length; j++) {
      const n = parseInt(mask[j], 16);
      for (let b = 0; b < 4; b++) {
        const date = c.dates[j * 4 + b];
        if (!(n & (1 << b)) || date === undefined) continue;
        rows.push({ date, origin: c.stations[o], destination: c.stations[d], depart, arrive, trainNo,
                    category: axe >= 0 ? c.axes[axe] : undefined, arrivalDays });
      }
    }
  }
  return rows;
}
```

```python
def decode_compact(c):
    rows = []
    for train in c["trains"]:
        o, d, depart, arrive, train_no, axe, mask = train[:7]
        for j, digit in enumerate(mask):
            n = int(digit, 16)
            for b in range(4):
                i = j * 4 + b
                if n & (1 << b) and i < len(c["dates"]):
                    rows.append({"date": c["dates"][i], "origin": c["stations"][o],
                                 "destination": c["stations"][d], "depart": depart,
                                 "arrive": arrive, "trainNo": train_no,
                                 "category": c["axes"][axe] if axe >= 0 else None})
                    if len(train) >= 8:
                        rows[-1]["arrivalDays"] = train[7]
    return rows
```

In TypeScript, copy [`src/compact.ts`](../src/compact.ts): it has no imports.

## What the fields mean

- **Times** are `HH:MM`, local time at the station. An `arrive` earlier than `depart` is on
  the next day unless the optional eighth field gives an explicit number of calendar
  days to add. `date` is the departure date from `origin`. Older v1 snapshots cannot
  preserve trips lasting 24 hours or more. Use native v2 data for those services.
- **Station names** are exactly as each operator publishes them, so the same city is spelled
  differently by different operators (`BRUXELLES MIDI`, `Bruxelles-Midi`…). Station ids
  are per operator and are made from the name, so a station renamed by its operator gets a
  new id. Read ids from `stations.json` instead of storing them for good.
- **`trainNo`** is the train number, or the line name when a feed has none (Germany and
  Norway: `ICE 1`, `F6`).
- **Seats.** For MAX passes (`seatKnown: true`), a train is listed only when SNCF showed a
  free MAX seat when the feed was read, about once a day; seats can go between two
  builds. For Interrail (`seatKnown: false`), no open data publishes pass-holder seats:
  the train runs and takes the pass, but the reservation quota may be sold out. Never tell
  users a seat is free when `seatKnown` is false.
- **`note`** carries pass rules no timetable can check (MAX SENIOR's peak periods,
  Interrail's residence rule). Show it next to results.
- **Window.** About 30 days ahead. `index.json` lists the exact `dates` per operator.

The [open train format](format.md) explains how each operator's feed is mapped and which
trains are kept.

## Freshness and caching

- The **Publish API** workflow rebuilds everything every day at 13:30 UTC, after SNCF's
  midday refresh, and after every change merged to `main`. `updatedAt` in `index.json` is
  the build time.
- GitHub Pages sends `ETag`, `Last-Modified` and `Cache-Control: max-age=600`, and gzips
  responses. Conditional requests (`If-None-Match`) are cheap.
- Please cache: re-fetching more than once an hour gains nothing. For heavy use (a busy
  backend, a bulk import), fetch `all.json` once a day and serve your own copy, or build the
  API yourself (below). GitHub Pages has a soft limit of 100 GB of traffic a month for the
  whole site, shared by everyone.

## MAX seat history

The SNCF feed only shows today's MAX seats. A daily snapshot is kept on the public `data`
branch, for computing seat odds by weekday, time or days before travel:

```
https://raw.githubusercontent.com/offware-apps/train-api/data/archive/max/2026/2026-10-06.json.gz
```

Gzipped JSON, one file per day; format in [archive.md](archive.md). The archive is outside
`/v1/` and its promise, though its format isn't expected to change.

## Licences and credit

The code is MIT. The data keeps each source's licence. Every source below allows
reuse, commercial use included, as long as you credit it where its licence asks. When you
show or redistribute an operator's trains, credit it, for example in your app's footer or
about page:

| Operator | Source | Licence | Credit line |
|----------|--------|---------|-------------|
| `sncf` | SNCF Open Data, `tgvmax` dataset | [Licence Ouverte 2.0](https://www.etalab.gouv.fr/licence-ouverte-open-licence/) | "SNCF Open Data", with the date of the data (`updatedAt`) |
| `renfe` | Renfe Data | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | "Renfe Data" |
| `nl` | OVapi, NDOV (Dutch national timetable) | [CC0](https://creativecommons.org/publicdomain/zero/1.0/) | none required; "OVapi / NDOV" appreciated |
| `de` | DELFI e.V. via gtfs.de | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | "DELFI e.V. / gtfs.de" |
| `it` | Trenitalia via the Italian National Access Point, GTFS by Clément Desouche | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | "Trenitalia, Italian NAP; GTFS by Clément Desouche" |
| `ch` | opentransportdata.swiss | [terms of use](https://opentransportdata.swiss/en/terms-of-use/): free use, source cited | "opentransportdata.swiss" |
| `no` | Entur | [NLOD 2.0](https://data.norge.no/nlod/en/2.0) | "Contains data under the Norwegian licence for Open Government data (NLOD) distributed by Entur" |
| `fi` | Fintraffic, digitraffic.fi | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | "Fintraffic / digitraffic.fi" |
| `ie` | National Transport Authority | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | "National Transport Authority" |
| `se` | Samtrafiken via [Trafiklab](https://trafiklab.se/api/gtfs-datasets/gtfs-sverige-2/) or the [Mobility Database archive](https://mobilitydatabase.org/feeds/gtfs/mdb-2661) | [CC0](https://creativecommons.org/publicdomain/zero/1.0/) | Samtrafiken / Trafiklab |
| `gb` | [GB Transit](https://planarnetwork.github.io/gb-transit/) by Planar Network, national rail only | [Rail Settlement Plan](https://raildata.org.uk/), [Knowledgebase](https://www.nationalrail.co.uk/developers/knowledgebase-data-feeds/), [OGL v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/) | See `attributions.txt` in the archive for Rail Delivery Group, National Rail Enquiries and Department for Transport |
| `gb` | Network Rail open data, SCHEDULE feed | [Network Rail data feeds licence](https://www.networkrail.co.uk/data-feeds/terms-and-conditions/) | "Contains information of Network Rail Infrastructure Limited" |

The `source` field in `index.json` repeats each source and licence, so an app can build its
credit line from it. A link back to this repository is welcome and never required. This
table is a summary: the source's own licence text is what applies.

## Stability

Everything under `/v1/` keeps working for the clients written against it:

- **Additive changes only.** New operators, passes, files, object fields and trailing
  elements in a compact train may appear at any time. Ignore what you don't know: unknown
  keys, and anything after the seventh element of a train.
- **Never in v1:** removing or renaming a path or field, changing a field's type or
  meaning, or changing how `dateMask` is read.
- **A breaking change gets a new version** at `/v2/`. `/v1/` then keeps being published,
  with data refreshed daily, for at least 6 months, and the change is announced in a
  GitHub issue labelled `api` and in this file.
- **Not covered:** which trains a source publishes, station names and ids (they follow the
  operator), an operator dropped because its source stops publishing or changes its
  licence, and a day's build failing (the previous day's files stay up).

## Self-hosting

The whole API is a build step, so you can run your own copy, on your own schedule:

```sh
git clone https://github.com/offware-apps/train-api && cd train-api
npm ci && npm run fetch && npm run build:api   # writes public/v1/ and public/v2/
```

The national feeds need about 12 GB of memory (`NODE_OPTIONS=--max-old-space-size=12288`).
Serve `public/` from any static host.

## Journey search

Use a local timetable for both [HTTP](../src/server.ts) and
[MCP](../src/mcp.ts). After `npm ci`, either run the full build above or
start in a clean checkout with the published Interrail stop pairs.

```sh
npm run import:v1 -- sncf renfe ie
TRAIN_API=public/v2 HOST=127.0.0.1 npm start
```

The [importer](../scripts/import-v1.ts) can also add a missing operator to a
full build before startup. Only name operators absent from the local index.
Imported trips have two stops and no coordinates. They cover the pairs the
source published, which can omit regional stops. Run a new build to refresh
the files. The index reports the oldest source timestamp in `dataAsOf`.

The server reads `TRAIN_API` as a directory or a v2 base URL. Set it explicitly
for local data. The default points at the public v2 preview, which may be
unpublished. When serving a local `v2` directory the server also serves the
static JSON under it and its sibling `v1`, when present. For Docker, mount
`public` read-only and set `TRAIN_API=/app/public/v2`.

### Updating the pass catalogue

Add a stable ID, product type, ISO country codes, terms and the operator
URL to the [local snapshot](../src/catalogue.json). Include a price only
when its currency and billing period are clear. Leave `planner` out until
a search profile can handle the product. Recheck the sources before
advancing `checked`. Run `npm run check` to validate the catalogue.

Each app can adopt a snapshot independently. Railmap keeps the full file
in `src/passes/catalogue.json`. For Postcards, the following command prints
the smaller index kept in `apps/postcards/src/features/passes/catalogue.json`.
Both apps build and run from their own checked-in copies.

```sh
jq '.passes |= map({id, name, countries, source, kind})' src/catalogue.json
```

### Queries

Open [coverage](http://127.0.0.1:8080/v2/coverage) first. Pick a date the
operators share, then find station or city IDs with
[places](http://127.0.0.1:8080/v2/places?q=madrid). Use a city ID for every
station in town. A name alone takes the best match. All endpoints use GET.

| Path | MCP tool | Parameters |
|---|---|---|
| `/v2/passes` | `train_passes` | Optional `country`, `kind` |
| `/v2/passes_for_destination` | `train_passes_for_destination` | `destination`, optional `country`, `kind` |
| `/v2/compare_passes` | `train_compare_passes` | Two or three distinct `ids`, optional `country` |
| `/v2/coverage` | `train_coverage` | None |
| `/v2/places` | `train_places` | `q`, up to 10 matches |
| `/v2/journeys` | `train_journeys` | `from`, `to`, `date`, optional `night`, `time`, `results` 1–10, `maxTrains` 1–6 |
| `/v2/reachable` | `train_reachable` | `from`, `date`, optional `night`, `time`, `maxTrains` 1–4, `limit` 1–100 |

[Find passes in Italy](http://127.0.0.1:8080/v2/passes_for_destination?destination=IT)
with a country code even when timetables are unavailable. City names and
IDs need the city directory. Filter by `pass`, `subscription` or `discount`.
To [compare passes](http://127.0.0.1:8080/v2/compare_passes?ids=interrail,italia-in-tour),
send comma-separated IDs over HTTP or an array over MCP.

The [catalogue](../src/catalogue.json) records the check date, operator
sources and the period for each price in euros. A country match alone
cannot establish train coverage. Only products with a `planner` value have a
Railmap search profile. Verify conditions and reservation fees at the source.

```sh
curl "http://127.0.0.1:8080/v2/journeys?from=paris&to=madrid&date=$DATE&time=06:00"
TRAIN_API=public/v2 npm run search -- paris madrid "$DATE" 06:00
```

For a sleeper on the final leg, pass `night=only`. To exclude sleepers even
on connections, pass `night=exclude`. Omit the parameter for both kinds.
The filter uses train families, so crossing midnight alone does not qualify.

A [directory](format.md) result with `timetable: false` has no loaded station.
Searching it returns 422. Overlapping origin and destination stations return
400, including a city paired with one of its own stations.

Use a real local departure date in `YYYY-MM-DD` and a 24-hour `HH:MM`.
[Validation](../src/queries.ts) rejects empty, repeated, unknown and out-of-range
parameters with HTTP 400. Unknown places return 404. A date outside the loaded
range returns 422. A timetable still loading returns 503. Check `/health` for
readiness. The [search specification](search.openapi.yaml) lists the defaults.

Journeys include stop counts, changes, duration in minutes, sources and operators'
booking links. Interrail seat availability is unknown. A leg's optional
`reservation` is an indicative second-class SNCF fee in euros, with its source
and check date. A missing quote means the fee is unknown. Reachable places
are sorted by journey duration and `total` counts them before the limit.
Without a limit, HTTP returns all matches and MCP returns up to 20.

The [loader](../src/load.ts) takes `OPERATORS` as a comma-separated list,
`PASS` defaults to `interrail`, `PORT` to 8080 and `RELOAD_HOURS` to 6.
At startup, `unavailable` lists missing operators. On refresh a dropped
operator leaves the previous network in use. Check the timestamp before travel.

### Connect a workflow

Copy [the MCP client configuration](../mcp.example.json) into the client and
replace the absolute path with your checkout. The client launches
`npm --silent --prefix /absolute/path/to/train-api run mcp` over stdio.
Keep `--silent` so npm leaves stdout to the protocol. The tools read the same
files independently of the HTTP process. They return JSON as structured
content and text. Reachable places default to 20 over MCP and all over HTTP.
No tool reserves seats or takes payment.

In a browser, use the [standalone search engine](../src/search.ts) with
[trip bundles](format.md). Railmap loads the station lists first and then the
operators a trip needs. A local Railmap dev server can proxy the HTTP server
with `TRAIN_API_ORIGIN=http://127.0.0.1:8080 npm run dev`.

## Help and requests

Open an issue on [offware-apps/train-api](https://github.com/offware-apps/train-api/issues)
for a bug, a wrong train, an operator to add, or a field you need.
