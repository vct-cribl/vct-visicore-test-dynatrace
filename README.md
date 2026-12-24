# Dynatrace test bench for Cribl Packs

A mock of the Dynatrace API, and end-to-end tests that run the [Dynatrace Metrics Pack][pack] in a real Cribl Stream
against it. They prove that the Pack collects every point once.

| Folder | What it holds |
| --- | --- |
| `mock/` | The mock API, as one [Mockoon](https://mockoon.com) file. No code. |
| `e2e/` | The tests. |

## Installation

Install [Bun](https://bun.sh), and Docker or Apple's `container`. There are no packages to install.

## Usage

### Run the tests

A run takes a little over a minute. The tests read the Pack from `PACK_DIR`.

```bash
git clone https://github.com/vct-cribl/vct-visicore-stream-dynatrace-metrics-v2-io pack
bun test e2e
```

| Variable | Default | Use |
| --- | --- | --- |
| `PACK_DIR` | `pack` in this repository | The Pack to test |
| `CRIBL_VERSION` | `4.21.2` | The Cribl version to test |
| `CRIBL_PORT` | `19000` | The local port. Use a different one for each run at the same time |
| `CONTAINER_CLI` | `container` on macOS, else `docker` | The container tool |

### What the tests guard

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

Add a test only for a new promise the Pack makes.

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

The mock follows Dynatrace's documentation. It proves the Pack's logic, not how a live environment behaves.

## Contributing

Open a pull request. The tests run on every one, on the oldest and the newest supported Cribl version.

## License

[Apache 2.0](LICENSE)

[pack]: https://github.com/vct-cribl/vct-visicore-stream-dynatrace-metrics-v2-io
