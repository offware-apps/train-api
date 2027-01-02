# train-api

> **Work in progress.** "train-api" is a placeholder name; the final name isn't chosen yet.

Open train data for rail passes: **MAX JEUNE**, **MAX SENIOR** and **Interrail**, one simple
API per operator, built from each operator's own open timetable:

| Operator | Source | Licence | Passes |
|----------|--------|---------|--------|
| `sncf` | SNCF Open Data `tgvmax` (TGV INOUI, Intercités) | Licence Ouverte | MAX JEUNE, MAX SENIOR, Interrail |
| `renfe` | Renfe Data, high-speed, long and medium distance (GTFS) | CC BY 4.0 | Interrail |
| `nl` | Dutch national timetable via OVapi (GTFS): international and Intercity trains | CC0 | Interrail |
| `de` | DELFI via gtfs.de (GTFS): German long-distance trains (ICE, IC, EC…) | CC BY 4.0 | Interrail |
| `it` | Trenitalia via Italy's National Access Point, converted to GTFS by [deryclem/trenitalia-gtfs](https://github.com/deryclem/trenitalia-gtfs) | CC BY 4.0 | Interrail |
| `ch` | [Swiss national timetable](https://opentransportdata.swiss/en/cookbook/timetable-cookbook/), long-distance trains, IR and RE | free use, source cited | Interrail |
| `no` | Entur (GTFS): Vy, Go-Ahead and SJ trains in Norway | NLOD | Interrail |
| `fi` | Fintraffic / digitraffic.fi (GTFS): VR long-distance trains | CC BY 4.0 | Interrail |
| `ie` | National Transport Authority (GTFS): Irish Rail, without the DART | CC BY 4.0 | Interrail |
| `se` | [GTFS Sverige 2](https://mobilitydatabase.org/feeds/gtfs/mdb-2661) from Samtrafiken, long-distance, night and regional trains | CC0 | Interrail |
| `gb` | [GB Transit](https://planarnetwork.github.io/gb-transit/) national rail timetable or Network Rail SCHEDULE | [Source licences](docs/developers.md) | Interrail |

Run `npm run fetch -- gb ch se` to refresh these three sources without an account.
The [Swiss reader](src/operators/ch.ts) selects the timetable year automatically.
With `TRAFIKLAB_KEY`, the [downloader](scripts/fetch.ts) tries Trafiklab first.
With `NETWORK_RAIL_EMAIL` and `NETWORK_RAIL_PASSWORD`, it tries Network Rail first.
Both fall back to the public downloads above.

The SNCF part is built on top of [MAX-Finder](https://github.com/offware-apps/MAX-Finder):
the same feed, without MAX-Finder's "free MAX seat only" filter, so every train an
Interrail holder can book shows up. Each operator is published on its own; trips that
change between operators aren't joined here.

No open data says whether an Interrail pass-holder seat is left, so Interrail trains are
published as running, with the seat `unknown`.

## Use the API

Free, no key, CORS open, refreshed daily: start with the [developer guide](docs/developers.md)
(endpoints, JS and Python examples, licences and credits, stability promise) and the
[OpenAPI spec](docs/openapi.yaml).

## Search journeys

[Journey search](docs/developers.md#journey-search) runs in a browser, on the
command line, over HTTP or as a [read-only MCP server](mcp.example.json).
Search cities and stations, find connections and explore reachable towns.
Interrail results show scheduled trains. Check pass-holder seats with the
operator before you travel.

## How it works

1. `npm run fetch` downloads every source to `data/raw/`: the SNCF `tgvmax` feed (every
   TGV INOUI and Intercités train for ~30 days) and each GTFS operator's zip, unzipped.
2. `npm run build:api` maps it to the [open train format](docs/format.md) and writes the
   static API to `public/v1/` in the compact snapshot format: each service is stored once
   with the dates it runs, about 20x smaller than the raw rows. It also writes trip bundles
   to `public/v2/` (preview): each train's whole run once, with the stations' coordinates,
   one file per operator to download and search offline.
3. The **Publish API** workflow does both daily and deploys `public/` to GitHub Pages.
   There is no server and no cost.

Live at <https://offware-apps.github.io/train-api/v1/index.json> once Pages is on
(Settings → Pages → Source: GitHub Actions).

## Develop

```sh
npm ci
npm run check                                              # typecheck + tests
npm run build:api -- tests/fixtures/sncf-tgvmax.sample.json \
  --gtfs renfe=tests/fixtures/gtfs-mini --gb tests/fixtures/gb-schedule.json \
  --from 2026-10-05                                          # build from the fixtures
```

## Next

- The front-end on top of MAX-Finder's search core, with Interrail as the pass.
- More operators through the same GTFS reader. Waiting on a free sign-up or a licence
  check: Belgium (SNCB), Austria (ÖBB), Denmark (Rejseplanen licence).

Data: SNCF Open Data (Licence Ouverte), Renfe Data (CC BY 4.0), OVapi / NDOV (CC0),
DELFI e.V. / gtfs.de (CC BY 4.0), Trenitalia via the Italian NAP and Clément Desouche
(CC BY 4.0), opentransportdata.swiss, Entur (NLOD), Fintraffic / digitraffic.fi (CC BY 4.0),
National Transport Authority (CC BY 4.0), Samtrafiken (CC0), contains information of
Network Rail Infrastructure Limited.
Code: MIT.
