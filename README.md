# Dynatrace test bench for Cribl Packs

A mock of the Dynatrace API and an end-to-end test that runs a real Cribl Stream against it. The Dynatrace Packs use it
to prove that they collect every point once.

| Folder | What it holds |
| --- | --- |
| `mock/` | The mock API, as one [Mockoon](https://mockoon.com) file. No code. |
| `e2e/` | The tests, and a small reference Pack that shows the collection design. |

## Installation

Install [Bun](https://bun.sh), and Docker or Apple's `container`. There are no packages to install.

## Usage

### Run the tests

A run takes less than a minute.

```bash
bun test e2e
```

| Variable | Default | Use |
| --- | --- | --- |
| `CRIBL_VERSION` | `4.21.2` | The Cribl version to test |
| `CRIBL_PORT` | `19000` | The local port. Use a different one for each run at the same time |
| `CONTAINER_CLI` | `container` on macOS, else `docker` | The container tool |

### Use the mock on its own

```bash
docker run --rm -p 3000:3000 -v "$PWD/mock:/data:ro" mockoon/cli:9.12.0 --data /data/dynatrace.json --port 3000
```

The base URL is `http://localhost:3000/api/v2`. Every request needs an `Authorization` header with any `Api-Token` or
`Bearer` value.

- `GET /metrics/query` needs `from` and `to` in epoch milliseconds, `resolution` (`1m`, or a number of points) and
  `metricSelector`.
- `GET /metrics` and `GET /problems` return pages. As in the real API, `nextPageKey` must be the only parameter.

The same slot always has the same value: the minute of its timestamp plus seven times the series number, modulo 100. A
timestamp marks the end of its slot. So a test can work out every expected point.

Words in the metric selector turn on special cases. `<to>` is the end of the window in milliseconds.

| Word | What the mock does |
| --- | --- |
| `fail_<to>` | Answers 500 for that window only |
| `limit_<to>` | Answers 429 for that window only |
| `empty_<to>` | Returns no series for that window only |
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
