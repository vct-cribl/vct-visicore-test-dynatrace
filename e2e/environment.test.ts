// Runs the Environment Pack in a real Cribl against the mock. Each test guards one promise the Pack makes.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { install, received, run, sleep, start, stop } from "./cribl";

setDefaultTimeout(150_000);

const T0 = 1_766_534_400;
const end = (window: number) => T0 + window * 300;

type Scenario = { job: "changes" | "inventory"; api: string; windows: number[]; splunk?: boolean };

const scenarios: Record<string, Scenario> = {
  once: { job: "changes", api: "problems", windows: [1, 2, 3] },
  // The mock fails the second page of window 6.
  failed: { job: "changes", api: "problems", windows: [5, 6, 7] },
  empty: { job: "changes", api: "attacks", windows: [1, 2, 3] },
  inventory: { job: "inventory", api: "slo", windows: [1, 2], splunk: true },
};

let output: any[] = [];

beforeAll(async () => {
  const url = await start();
  for (const [name, { api, splunk }] of Object.entries(scenarios)) {
    await install(`e2e_${name}`, ({ vars, jobs }) => {
      vars.vct_dynatrace_url.value = `'${url}'`;
      vars.vct_dynatrace_token.value = "test";
      vars.vct_enable_splunk_fields.value = `${splunk ?? false}`;
      for (const { collector, input } of Object.values(jobs)) {
        const { items } = JSON.parse(collector.conf.discovery.manualDiscoverResult);
        collector.conf.discovery.manualDiscoverResult = JSON.stringify({ items: items.filter((item: any) => item.id === api) });
        input.metadata.push({ name: "scenario", value: `'${name}'` });
      }
    });
  }
  await Promise.all(Object.entries(scenarios).map(async ([name, { job, windows }]) => {
    for (const w of windows) await run(`e2e_${name}`, `vct_in_dynatrace_environment_${job}`, end(w - 1), end(w));
  }));
  for (let last = -1; output.length !== last; ) {
    last = output.length;
    await sleep(3000);
    output = await received();
  }
});
afterAll(stop);

const sent = (name: string) =>
  output.filter((e) => e.fields.scenario === name).map((e) => ({ ...e, time: Number(e.time), item: JSON.parse(e.event) }));
const problems = (name: string) => sent(name).map(({ item, time }) => `${item.problemId} ${item.status} ${time}`).sort();

/** The mock's own rule: on each page, a problem starts every minute and ends 7 minutes later. */
function truth(from: number, to: number): string[] {
  const all: string[] = [];
  for (const page of ["a", "b"])
    for (let time = from; time < to; time += 60)
      all.push(`P-${page}-${time * 1000} OPEN ${time}`, `P-${page}-${(time - 420) * 1000} CLOSED ${time}`);
  return all.sort();
}

test("a problem arrives once when it starts and once when it ends, from every page", () => {
  expect(problems("once")).toEqual(truth(end(0), end(3)));
});

test("after a failed page, the next run brings every problem and every end", () => {
  // The catch-up window is longer. A problem that starts and ends inside it arrives once, as closed.
  const id = (p: string) => p.split(" ")[0];
  const [got, want] = [problems("failed"), truth(end(4), end(7))];
  expect([...new Set(got.map(id))].sort()).toEqual([...new Set(want.map(id))].sort());
  expect(want.filter((p) => p.includes("CLOSED") && !got.includes(p))).toEqual([]);
});

test("an empty last page still moves the state", () => {
  const minutes = Array.from({ length: 15 }, (_, i) => T0 + i * 60);
  expect(sent("empty").map((e) => e.time).sort()).toEqual(minutes);
});

test("inventory sends the full list on every run, with the run's time, index and sourcetype", () => {
  const list = sent("inventory").map((e) => `${e.item.id} ${e.time} ${e.index} ${e.sourcetype}`);
  const run = (w: number) => ["S-1", "S-2", "S-3"].map((id) => `${id} ${end(w)} main dynatrace:slo`);
  expect(list.sort()).toEqual([...run(1), ...run(2)].sort());
});
