// Collects from the mock with a real Cribl and compares the output with the exact points the mock serves.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { collectors, install, onDisk, type Pack, received, run, savedState, sleep, start, stop } from "./cribl";

setDefaultTimeout(150_000);

const T0 = 1_766_534_400;
const WINDOW = 300;
const TOKEN = "dt0c01.TESTONLY.5f1e7a";
const end = (window: number) => T0 + window * WINDOW;
const ms = (window: number) => end(window) * 1000;

type Scenario = {
  selector?: string;
  items?: { id: string; selector: string }[];
  job?: "series" | "single" | "split";
  windows?: number[];
  change?: (pack: Pack) => void;
};
const setVar = (name: string, value: string) => (pack: Pack) => { pack.vars[name].value = value; };

const scenarios: Record<string, Scenario> = {
  plain: { selector: "plain.cpu:avg,plain.cpu:max,plain.mem" },
  events: { selector: "events.cpu", change: setVar("vct_dynatrace_output", "'events'") },
  both: { selector: "both.cpu", change: setVar("vct_dynatrace_output", "'both'") },
  single: { selector: "single.cpu,single.mem", job: "single" },
  catchup: {
    items: [
      { id: "bad", selector: `catchup.fail_${ms(2)},catchup.beside` },
      { id: "good", selector: "catchup.good" },
    ],
  },
  catchupsingle: { selector: `catchupsingle.fail_${ms(2)},catchupsingle.beside`, job: "single" },
  limited: { selector: `limited.limit_${ms(2)}` },
  replay: { selector: "replay.cpu", windows: [1, 2, 1, 3] },
  edge: { selector: "edge.cpu" },
  nofilter: {
    selector: "nofilter.edge",
    change: (pack) => {
      const drop = pack.pipeline.functions.find((f: any) => f.id === "drop");
      drop.filter = "_point[1] === null";
    },
  },
  empty: { selector: `empty.empty_${ms(2)}` },
  nulls: { selector: "nulls.cpu" },
  names: { selector: "names.cpu", windows: [1] },
  outage: { selector: "outage.cpu", windows: [1, 11], change: setVar("vct_dynatrace_max_catchup_seconds", "600") },
  many: { selector: "many.cpu", windows: [1] },
  split: { selector: "split.cpu,split.mem", job: "split" },
  splitcatchup: { selector: `splitcatchup.fail_${ms(2)},splitcatchup.beside`, job: "split" },
  splunk: {
    selector: "splunk.cpu",
    windows: [1],
    change: (pack) => {
      setVar("vct_dynatrace_output", "'both'")(pack);
      setVar("vct_enable_splunk_fields", "true")(pack);
    },
  },
  notoken: { selector: "notoken.cpu", windows: [1], change: setVar("vct_dynatrace_token", "") },
};

const failed: Record<string, number[]> = {};
const state: Record<string, Record<string, any>> = {};
let leaks: string[] = [];
let unchanged: any[] = [];
let output: any[] = [];
let generated: any[] = [];

beforeAll(async () => {
  const url = await start();
  await install("e2e_unchanged");
  for (const [name, s] of Object.entries(scenarios)) {
    await install(`e2e_${name}`, (pack) => {
      pack.vars.vct_dynatrace_url.value = `'${url}'`;
      pack.vars.vct_dynatrace_token.value = TOKEN;
      if (s.selector) pack.vars[s.job === "split" ? "vct_dynatrace_discover_selector" : "vct_dynatrace_selector"].value = `'${s.selector}'`;
      for (const job of Object.values(pack.jobs)) {
        job.input.staleChannelFlushMs = 1000;
        if (s.items) job.collector.conf.discovery.manualDiscoverResult = JSON.stringify({ items: s.items });
      }
      s.change?.(pack);
    });
  }
  // Cribl runs at most 10 jobs at a time.
  const queue = Object.entries(scenarios);
  const work = async (): Promise<void> => {
    const next = queue.shift();
    if (!next) return;
    const [name, s] = next;
    const job = `vct_in_dynatrace_metrics_${s.job ?? "series"}`;
    failed[name] = [];
    for (const w of s.windows ?? [1, 2, 3]) failed[name].push(await run(`e2e_${name}`, job, end(w - 1), end(w)));
    state[name] = await savedState(`e2e_${name}`, job);
    return work();
  };
  await Promise.all(Array.from({ length: 8 }, work));
  // The Destination flushes every second. Wait until the count stops growing.
  for (let last = -1; output.length !== last; ) {
    last = output.length;
    await sleep(3000);
    output = await received();
  }
  leaks = await onDisk(TOKEN);
  unchanged = await collectors("e2e_unchanged");
  // Last, because a Datagen never stops sending.
  await install("e2e_datagen", (pack) => {
    pack.inputs = {
      datagen: {
        type: "datagen", disabled: false, sendToRoutes: true,
        samples: [{ sample: "vct_dynatrace_metrics", eventsPerSec: 10 }],
        metadata: [{ name: "datatype", value: "'dynatrace:metrics'" }],
      },
    };
  });
  await sleep(8000);
  generated = (await received()).slice(output.length);
});
afterAll(stop);

type Point = { metric: string; host: string; time: number; value: number };
const text = (p: Point) => `${p.metric} ${p.host} ${p.time} ${p.value}`;
const flat = (e: any): Point & { kind: string; fields: any } => {
  const kind = e.fields?.metric_name ? "metric" : "event";
  const fields = kind === "metric" ? e.fields : { ...e.fields, ...e.event };
  return {
    kind, fields, time: Number(e.time), host: fields["dt.entity.host"],
    metric: fields.metric_name ?? fields.metric, value: Number(fields._value ?? fields.value),
  };
};
const got = (name: string, kind = "metric") => output.map(flat).filter((e) => e.kind === kind && e.metric?.startsWith(`${name}.`));
const dimensions = (name: string) => [...new Set(got(name).flatMap((e) => Object.keys(e.fields)))].sort();
const points = (name: string, kind?: string) => got(name, kind).map(text).sort();

/** The mock's own rule: one value per slot end, after `from` and up to `to`. */
function truth(metrics: string[], from: number, to: number, { step = 60, series = 3 } = {}): string[] {
  const all: string[] = [];
  for (const metric of metrics)
    for (let s = 0; s < series; s++)
      for (let time = from + step; time <= to; time += step)
        all.push(text({ metric, host: `HOST-${s}`, time, value: (time / 60 + s * 7) % 100 }));
  return all.sort();
}

test("the Pack installs from its own files, with every Collector off and 5 minutes behind", () => {
  expect(unchanged.map((job) => job.id).sort()).toEqual(
    ["series", "single", "split"].map((job) => `vct_in_dynatrace_metrics_${job}`),
  );
  for (const { schedule } of unchanged) {
    expect(schedule).toMatchObject({ enabled: false, resumeMissed: false, run: { earliest: "-10m@m", latest: "-5m@m" } });
  }
});

test("the split input reads every page of the metric list and delivers every point once", () => {
  expect(points("split")).toEqual(truth(["split.cpu", "split.mem", "split.cpu.page2"], T0, end(3)));
});

test("in the split input, one failed metric catches up and the others advance", () => {
  expect(failed.splitcatchup).toEqual([0, 1, 0]);
  expect(points("splitcatchup")).toEqual(
    truth([`splitcatchup.fail_${ms(2)}`, "splitcatchup.beside", "splitcatchup.fail.page2"], T0, end(3)),
  );
});

test("Splunk fields give metrics and events an index each, and are not dimensions", () => {
  const sent = output.filter((e) => flat(e).metric === "splunk.cpu");
  const where = sent.map((e) => `${flat(e).kind} ${e.index} ${e.sourcetype}`);
  expect([...new Set(where)].sort()).toEqual(["event main dynatrace:metrics", "metric metrics dynatrace:metrics"]);
  expect(points("splunk")).toEqual(truth(["splunk.cpu"], T0, end(1)));
  expect(dimensions("splunk")).toEqual(["_value", "cribl", "dt.entity.host", "metric_name"]);
});

test("the sample file drives the same Pipeline from a Datagen", () => {
  expect(new Set(generated.map((e) => flat(e).metric)).size).toBe(10);
});

test("three runs in a row deliver every point once, and :avg and :max stay separate", () => {
  expect(points("plain")).toEqual(truth(["plain.cpu.avg", "plain.cpu.max", "plain.mem"], T0, end(3)));
});

test("events mode delivers events only", () => {
  expect(points("events", "event")).toEqual(truth(["events.cpu"], T0, end(3)));
  expect(points("events")).toEqual([]);
});

test("both mode delivers one metric and one event per point", () => {
  expect(points("both")).toEqual(truth(["both.cpu"], T0, end(3)));
  expect(points("both", "event")).toEqual(truth(["both.cpu"], T0, end(3)));
});

test("the single input delivers one value per interval", () => {
  expect(points("single")).toEqual(truth(["single.cpu", "single.mem"], T0, end(3), { step: WINDOW }));
});

test("a failed selector holds its state and catches up while the others advance", () => {
  expect(failed.catchup).toEqual([0, 1, 0]);
  expect(points("catchup")).toEqual(truth([`catchup.fail_${ms(2)}`, "catchup.beside", "catchup.good"], T0, end(3)));
});

test("the single input returns normal-size values after a failed run", () => {
  expect(failed.catchupsingle).toEqual([0, 1, 0]);
  expect(points("catchupsingle")).toEqual(
    truth([`catchupsingle.fail_${ms(2)}`, "catchupsingle.beside"], T0, end(3), { step: WINDOW }),
  );
});

test("a rate limit that outlasts the retries is caught up by the next run", () => {
  expect(failed.limited).toEqual([0, 1, 0]);
  expect(points("limited")).toEqual(truth([`limited.limit_${ms(2)}`], T0, end(3)));
});

test("replaying an old window adds nothing and does not move state back", () => {
  expect(points("replay")).toEqual(truth(["replay.cpu"], T0, end(3)));
  expect(state.replay.default.windowEnd).toBe(end(3));
});

test("slots on the window start and after the window end are not repeated", () => {
  expect(points("edge")).toEqual(truth(["edge.cpu"], T0, end(3)));
});

test("without the window filter the same data has duplicates", () => {
  const all = points("nofilter");
  expect(all.length).toBeGreaterThan(new Set(all).size);
});

test("an empty result moves state on and the next window is complete", () => {
  const metric = [`empty.empty_${ms(2)}`];
  expect(points("empty")).toEqual([...truth(metric, T0, end(1)), ...truth(metric, end(2), end(3))].sort());
});

test("null values are dropped", () => {
  expect(points("nulls")).toEqual(truth(["nulls.cpu"], T0, end(3)).filter((p) => Number(p.split(" ")[2]) % 300 !== 0));
});

test("awkward dimensions keep their value and damage nothing", () => {
  expect(points("names")).toEqual(truth(["names.cpu"], T0, end(1)));
  for (const { fields } of got("names")) {
    expect(fields).toMatchObject({ dt_host: "a", dt_index: "b", dt_value: "c", tier: "other" });
  }
});

test("only Dynatrace's own dimensions are sent, besides the cribl field the Destination adds", () => {
  expect(dimensions("plain")).toEqual(["_value", "cribl", "dt.entity.host", "metric_name"]);
});

test("a long outage resumes at the catch-up limit", () => {
  expect(points("outage")).toEqual([...truth(["outage.cpu"], T0, end(1)), ...truth(["outage.cpu"], end(9), end(11))].sort());
});

test("a metric with 5,000 series arrives whole", () => {
  expect(points("many")).toEqual(truth(["many.cpu"], T0, end(1), { series: 5000 }));
});

test("the token reaches the API and stays out of the job files and logs", () => {
  expect(failed.notoken).toEqual([1]);
  expect(failed.plain).toEqual([0, 0, 0]);
  expect(leaks).toEqual([]);
});
