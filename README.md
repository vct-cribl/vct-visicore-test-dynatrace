# Dynatrace test bench for Cribl Packs

A mock of the Dynatrace API, and end-to-end tests that run the [Metrics Pack][metrics], the
[Environment Pack][environment] and the [Grail Pack][grail] in a real Cribl Stream against it. They prove that the Packs
collect every item once.

| Folder | What it holds |
| --- | --- |
| `mock/` | The mock API, as one [Mockoon](https://mockoon.com) file. No code. |
| `e2e/` | The tests. |

## Installation

Install [Bun](https://bun.sh), and Docker or Apple's `container`. There are no packages to install.

## Usage

### Run the tests

Each Pack has its own test file. A run takes under a minute. The tests read the Pack from `PACK_DIR`.

```bash
git clone https://github.com/vct-cribl/vct-visicore-stream-dynatrace-metrics-v2-io pack
bun test e2e/metrics
```

For the other Packs, clone that one and run `bun test e2e/environment` or `bun test e2e/grail`.

| Variable | Default | Use |
| --- | --- | --- |
| `PACK_DIR` | `pack` in this repository | The Pack to test |
| `CRIBL_VERSION` | `4.21.2` | The Cribl version to test |
| `CRIBL_PORT` | `19000` | The local port. Use a different one for each run at the same time |
| `CONTAINER_CLI` | `container` on macOS, else `docker` | The container tool |

### What the tests guard

#### Metrics Pack

| Test | Catches |
| --- | --- |
| Every point once | Duplicates or gaps where two windows meet |
| Failed request | Lost data after an error |
| Single input | A wrong average after a catch-up |
| Split input | A missed page, or one bad metric holding back the rest |
| Output | A wrong index, sourcetype or dimension in Splunk |
| Outage and replay | State that moves back, or a request for too long a window |
| Token | A token written to a job file or log |
| 5,000 series | A Pipeline that runs out of memory |

#### Environment Pack

| Test | Catches |
| --- | --- |
| Problem start and end | Duplicates, gaps, a missed page, or an open problem sent on every run |
| Failed page | Lost data after an error |
| Empty last page | State that stays behind, so that page 1 repeats forever |
| Inventory | A missed list, or a wrong time, index or sourcetype |

#### Grail Pack

| Test | Catches |
| --- | --- |
| Every record once | Duplicates or gaps where two windows meet, or a wrong time, index or sourcetype |
| Full result | Records lost or repeated when a query returns more than the limit |
| Unfinished query | State that moves on without the records |

Add a test only for a new promise a Pack makes.

### Use the mock on its own

```bash
docker run --rm -p 3000:3000 -v "$PWD/mock:/data:ro" mockoon/cli:9.12.0 --data /data/dynatrace.json --port 3000
```

The base URL is `http://localhost:3000/api/v2`. Every request needs an `Authorization` header with any `Api-Token` or
`Bearer` value.

- `GET /metrics/query` needs `from` and `to` in epoch milliseconds, `resolution` in minutes, such as `5m`, and
  `metricSelector`. It refuses `1` with the text of the real API. The real API also takes 2 or more points, and `Inf`.
- `GET /metrics` returns two pages. As in the real API, `nextPageKey` must be the only parameter next time. The list
  repeats the names in the selector, plus one on the second page. It does not expand wildcards.

- `GET /problems`, `GET /attacks` and `GET /slo` return two pages. A new problem starts every minute on each page and
  lasts 7 minutes. The second page of attacks is always empty. The second page of problems answers 500 when `to` is
  `1766536200000`. As in the real API, `slo` refuses `evaluate=true` with more than 25 on a page.

- `POST /query:execute` needs a `Bearer` token. It returns three records with the same time for every 10 seconds, up to
  `maxResultRecords`, and also those on the end of the window. It ignores the query itself. It answers that the query is
  still running when the window ends at `2025-12-24T00:30:00.000Z`.

The same slot always has the same value: the minute of its timestamp plus seven times the series number, modulo 100. A
timestamp marks the end of its slot. So a test can work out every expected point.

Words in the metric selector turn on special cases. `<to>` is the end of the window in milliseconds.

| Word | What the mock does |
| --- | --- |
| `fail_<to>` | Answers 500 for that window only |
| `edge` | Adds a slot on the window start and one after the window end |
| `nulls` | Makes every fifth value `null` |
| `names` | Adds dimensions called `host`, `index` and `value`, and one that is `null` |
| `many` | Returns 5,000 series |

### What the mock does not prove

The mock proves the logic of the Packs, not how a live environment behaves. When the real API refuses something, make
the mock refuse it too.

## Contributing

Open a pull request. The tests run on every one, on the oldest and the newest supported Cribl version.

## License

[Apache 2.0](LICENSE)

[metrics]: https://github.com/vct-cribl/vct-visicore-stream-dynatrace-metrics-v2-io
[environment]: https://github.com/vct-cribl/vct-visicore-stream-dynatrace-environment-v2-io
[grail]: https://github.com/vct-cribl/vct-visicore-stream-dynatrace-grail-io
