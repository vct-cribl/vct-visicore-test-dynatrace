// Runs the Pack in a real Cribl against the mock, and compares the output with the exact points the mock serves.
// Each test guards one promise the Pack makes.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { install, onDisk, type Pack, received, run, sleep, start, stop } from "./cribl";

setDefaultTimeout(150_000);

const T0 = 1_766_534_400;
const WINDOW = 300;
const TOKEN = "dt0c01.TESTONLY.5f1e7a";
const end = (window: number) => T0 + window * WINDOW;
/** The mock answers 500 to any request for the second window that holds this word. */
const FAIL = `fail_${end(2) * 1000}`;

type Scenario = { job: "series" | "single" | "split"; selector: string; windows?: number[]; set?: Record<string, string> };

const scenarios: Record<string, Scenario> = {
  once: { job: "series", selector: "once.edge:avg,once.edge:max,once.nulls" },
  retry: { job: "series", selector: `retry.${FAIL},retry.cpu` },
  single: { job: "single", selector: `single.${FAIL},single.cpu` },
  split: { job: "split", selector: `split.${FAIL},split.cpu` },
  output: {
    job: "series", selector: "output.names", windows: [1],
    set: { vct_dynatrace_output: "'both'", vct_enable_splunk_fields: "true" },
  },
  // An outage of nine windows, then a replay of the first window, then the next one.
  recovery: {
    job: "series", selector: "recovery.cpu", windows: [1, 11, 1, 12], set: { vct_dynatrace_max_catchup_seconds: "600" },
  },
  many: { job: "series", selector: "many.cpu", windows: [1] },
};

let output: any[] = [];
let leaks: string[] = [];

beforeAll(async () => {
  const url = await start();
  const names = Object.keys(scenarios);
  for (const name of names) {
    const { job, selector, set } = scenarios[name];
    await install(`e2e_${name}`, (pack: Pack) => {
      const values = {
        vct_dynatrace_url: `'${url}'`,
        vct_dynatrace_token: TOKEN,
        [job === "split" ? "vct_dynatrace_discover_selector" : "vct_dynatrace_selector"]: `'${selector}'`,
        ...set,
      };
      for (const [key, value] of Object.entries(values)) pack.vars[key].value = value;
      for (const each of Object.values(pack.jobs)) each.input.staleChannelFlushMs = 1000;
    });
  }
  await Promise.all(names.map(async (name) => {
    const { job, windows = [1, 2, 3] } = scenarios[name];
    for (const w of windows) await run(`e2e_${name}`, `vct_in_dynatrace_metrics_${job}`, end(w - 1), end(w));
  }));
  // The Destination flushes every second. Wait until the count stops growing.
  for (let last = -1; output.length !== last; ) {
    last = output.length;
    await sleep(3000);
    output = await received();
  }
  leaks = await onDisk(TOKEN);
});
afterAll(stop);

type Point = { metric: string; host: string; time: number; value: number };
const text = (p: Point) => `${p.metric} ${p.host} ${p.time} ${p.value}`;
const sent = (name: string, kind: "metric" | "event" = "metric") =>
  output
    .map((e) => ({ ...e, kind: e.fields?.metric_name ? "metric" : "event", all: { ...e.fields, ...(e.fields?.metric_name ? {} : e.event) } }))
    .filter((e) => e.kind === kind && (e.all.metric_name ?? e.all.metric)?.startsWith(`${name}.`));
const points = (name: string, kind?: "metric" | "event") =>
  sent(name, kind)
    .map(({ time, all }) => text({
      metric: all.metric_name ?? all.metric, host: all["dt.entity.host"], time: Number(time), value: Number(all._value ?? all.value),
    }))
    .sort();

/** The mock's own rule: one value per slot end, after the first window's start and up to the last window's end. */
function truth(metrics: string[], { windows = 3, step = 60, series = 3 } = {}): string[] {
  const all: string[] = [];
  for (const metric of metrics)
    for (let s = 0; s < series; s++)
      for (let time = T0 + step; time <= end(windows); time += step)
        // The mock's "nulls" metrics have no value every fifth minute.
        if (!metric.includes("nulls") || time % 300) all.push(text({ metric, host: `HOST-${s}`, time, value: (time / 60 + s * 7) % 100 }));
  return all.sort();
}

test("every point arrives exactly once, even when Dynatrace returns slots outside the window", () => {
  expect(points("once")).toEqual(truth(["once.edge.avg", "once.edge.max", "once.nulls"]));
});

test("after a failed request, the next run fills the gap", () => {
  expect(points("retry")).toEqual(truth([`retry.${FAIL}`, "retry.cpu"]));
});

test("the single input returns one value per interval, also when it catches up", () => {
  expect(points("single")).toEqual(truth([`single.${FAIL}`, "single.cpu"], { step: WINDOW }));
});

test("the split input finds metrics on every page, and one failing metric loses nothing", () => {
  expect(points("split")).toEqual(truth([`split.${FAIL}`, "split.cpu", "split.fail.page2"]));
});

test("each point becomes a metric and an event, with the right index, sourcetype and dimensions", () => {
  expect(points("output")).toEqual(truth(["output.names"], { windows: 1 }));
  expect(points("output", "event")).toEqual(truth(["output.names"], { windows: 1 }));
  const [metric] = sent("output");
  const [event] = sent("output", "event");
  expect([metric.index, metric.sourcetype]).toEqual(["metrics", "dynatrace:metrics"]);
  expect([event.index, event.sourcetype]).toEqual(["main", "dynatrace:metrics"]);
  const { _value, metric_name, cribl, ...dimensions } = metric.fields;
  expect(dimensions).toEqual({ "dt.entity.host": expect.any(String), dt_host: "a", dt_index: "b", dt_value: "c", tier: "other" });
});

test("after a long outage it resumes at the limit, and an old replay does not move it back", () => {
  const time = (point: string) => Number(point.split(" ")[2]);
  expect(points("recovery")).toEqual(
    truth(["recovery.cpu"], { windows: 12 }).filter((p) => time(p) <= end(1) || time(p) > end(9)),
  );
});

test("the token stays out of Cribl's job files and logs", () => {
  expect(leaks).toEqual([]);
});

test("a metric with 5,000 series arrives whole", () => {
  expect(points("many")).toEqual(truth(["many.cpu"], { windows: 1, series: 5000 }));
});
