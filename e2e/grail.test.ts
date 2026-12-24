// Runs the Grail Pack in a real Cribl against the mock. Each test guards one promise the Pack makes.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { install, received, run, sleep, start, stop } from "./cribl";

setDefaultTimeout(150_000);

const T0 = 1_766_534_400;
const end = (window: number) => T0 + window * 300;

type Scenario = { windows: number[]; max?: number; splunk?: boolean };

const scenarios: Record<string, Scenario> = {
  once: { windows: [1, 2, 3], splunk: true },
  // A window holds 90 records, but a run returns 60 at most. Two more runs of the last window catch up.
  full: { windows: [1, 2, 3, 3, 3], max: 60 },
  // The mock does not finish the query of window 6.
  unfinished: { windows: [5, 6, 7] },
};

let output: any[] = [];

beforeAll(async () => {
  const url = await start();
  for (const [name, { max, splunk }] of Object.entries(scenarios)) {
    await install(`e2e_${name}`, ({ vars, jobs }) => {
      vars.vct_dynatrace_url.value = `'${url}'`;
      vars.vct_dynatrace_token.value = "test";
      vars.vct_enable_splunk_fields.value = `${splunk ?? false}`;
      if (max) vars.vct_dynatrace_max_records.value = `${max}`;
      for (const { collector, input } of Object.values(jobs)) {
        const { items } = JSON.parse(collector.conf.discovery.manualDiscoverResult);
        collector.conf.discovery.manualDiscoverResult = JSON.stringify({ items: items.filter((item: any) => item.id === "logs") });
        input.metadata.push({ name: "scenario", value: `'${name}'` });
      }
    });
  }
  await Promise.all(Object.entries(scenarios).map(async ([name, { windows }]) => {
    for (const w of windows) await run(`e2e_${name}`, "vct_in_dynatrace_grail_query", end(w - 1), end(w));
  }));
  for (let last = -1; output.length !== last; ) {
    last = output.length;
    await sleep(3000);
    output = await received();
  }
});
afterAll(stop);

const sent = (name: string) => output.filter((e) => e.fields.scenario === name);
const ids = (name: string) => sent(name).map((e) => JSON.parse(e.event).id).sort();

/** The mock's own rule: three records with the same time, every 10 seconds. It also returns those on the window end. */
function truth(from: number, to: number): string[] {
  const all: string[] = [];
  for (let time = from; time < to; time += 10) for (const n of [0, 1, 2]) all.push(`R-${time * 1000}-${n}`);
  return all.sort();
}

test("every record arrives once, with its own time, index and sourcetype", () => {
  expect(ids("once")).toEqual(truth(end(0), end(3)));
  for (const e of sent("once")) {
    expect(Number(e.time) * 1000).toBe(Date.parse(JSON.parse(e.event).timestamp));
    expect([e.index, e.sourcetype]).toEqual(["main", "dynatrace:logs"]);
  }
});

test("when a result is full, the next run goes on without a gap or a duplicate", () => {
  expect(ids("full")).toEqual(truth(end(0), end(3)));
});

test("after a query that did not finish, the next run brings its records", () => {
  expect(ids("unfinished")).toEqual(truth(end(4), end(7)));
});
