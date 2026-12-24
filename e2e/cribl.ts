// Runs a real Cribl Stream and the Mockoon mock in containers. Works with Docker and with Apple's `container`.
import { $ } from "bun";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = process.env.CONTAINER_CLI ?? (process.platform === "darwin" ? "container" : "docker");
const version = process.env.CRIBL_VERSION ?? "4.21.2";
const port = Number(process.env.CRIBL_PORT ?? 19000);
const cribl = `dynatrace-e2e-cribl-${port}`;
const mock = `dynatrace-e2e-mock-${port}`;
const root = join(import.meta.dir, "..");
const source = process.env.PACK_DIR ?? join(root, "pack");
const packs: string[] = [];
let token = "";

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function api(method: string, path: string, body?: unknown): Promise<any> {
  const file = body instanceof Uint8Array;
  const res = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      "Content-Type": file ? "application/octet-stream" : "application/json",
    },
    body: file ? new Blob([body as Uint8Array<ArrayBuffer>]) : body && JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : {};
}

async function until(what: string, check: () => Promise<unknown>, tries = 80) {
  for (let i = 0; i < tries; i++) {
    if (await check().catch(() => false)) return;
    await sleep(500);
  }
  throw new Error(`Timed out: ${what}`);
}

async function address(name: string): Promise<string> {
  const [info] = JSON.parse(await $`${cli} inspect ${name}`.text());
  const text = JSON.stringify(info.networks ?? info.status?.networks ?? info.NetworkSettings);
  const ip = text.match(/"(?:ipv4Address|address|IPAddress)":"(\d+\.\d+\.\d+\.\d+)/)?.[1];
  if (!ip) throw new Error(`No address for ${name}`);
  return ip;
}

export async function start(): Promise<string> {
  await stop();
  await $`${cli} run -d --name ${mock} -v ${join(root, "mock")}:/data:ro docker.io/mockoon/cli:9.12.0 --data /data/dynatrace.json --port 3000`.quiet();
  await $`${cli} run -d --name ${cribl} -m 3G ${cli === "docker" ? "--cpus" : "-c"} 3 -p 127.0.0.1:${port}:9000 docker.io/cribl/cribl:${version}`.quiet();
  await until("Cribl login", async () => {
    token = (await api("POST", "/auth/login", { username: "admin", password: "admin" })).token;
    return token;
  }, 20);
  await $`${cli} cp ${join(import.meta.dir, "sink.js")} ${cribl}:/tmp/sink.js`.quiet();
  await $`${cli} exec -d ${cribl} /opt/cribl/bin/cribl node /tmp/sink.js`.quiet();
  const sink = {
    id: "sink", type: "splunk_hec", loadBalanced: false, url: "http://127.0.0.1:18088/services/collector/event",
    authType: "manual", token: "test", compress: false, flushPeriodSec: 1, nextQueue: "indexQueue", tcpRouting: "nowhere",
    systemFields: [], onBackpressure: "block",
  };
  await until("Destination API", () => api("POST", "/system/outputs", sink).then(() => true));
  await api("PATCH", "/system/outputs/default", { id: "default", type: "default", defaultId: "sink" });
  return `http://${await address(mock)}:3000/api/v2`;
}

export async function stop() {
  for (const name of [cribl, mock]) await $`${cli} rm -f ${name}`.quiet().nothrow();
}

export type Pack = { vars: Record<string, any>; jobs: Record<string, any>; pipeline: any; inputs?: any };

/** Installs the Pack under its own id, so every scenario has its own saved state. Without a change, the files stay as they are. */
export async function install(id: string, change?: (pack: Pack) => void) {
  const dir = mkdtempSync(join(tmpdir(), "dynatrace-pack-"));
  await $`cp -R ${["default", "data", "package.json"].map((path) => join(source, path))} ${dir}`;
  if (change) {
    const files = { vars: "vars.yml", jobs: "jobs.yml", pipeline: "pipelines/vct_dynatrace_metrics/conf.yml" };
    const read = async (file: string) => Bun.YAML.parse(await Bun.file(join(dir, "default", file)).text());
    const pack = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([k, f]) => [k, await read(f)]))) as Pack;
    change(pack);
    if (pack.inputs) writeFileSync(join(dir, "default/inputs.yml"), JSON.stringify({ inputs: pack.inputs }));
    for (const [key, file] of Object.entries(files)) writeFileSync(join(dir, "default", file), JSON.stringify(pack[key as keyof Pack]));
  }
  await $`tar -czf ${dir}.crbl -C ${dir} .`;
  const upload = await api("PUT", `/packs?filename=${id}.crbl`, new Uint8Array(await Bun.file(`${dir}.crbl`).arrayBuffer()));
  await api("POST", "/packs", { id, source: upload.source });
  await $`rm -rf ${dir} ${dir}.crbl`;
  packs.push(id);
}

export async function collectors(pack: string): Promise<any[]> {
  return (await api("GET", `/p/${pack}/lib/jobs`)).items;
}

/** One full run over a fixed window. Returns how many Collect tasks failed. */
export async function run(pack: string, job: string, earliest: number, latest: number): Promise<number> {
  const saved = (await api("GET", `/p/${pack}/lib/jobs/${job}`)).items[0];
  const settings = { ...saved.schedule.run, mode: "run", timeRangeType: "absolute", earliest, latest };
  const started = (await api("POST", `/p/${pack}/jobs`, { ...saved, run: settings })).items[0];
  let failed = -1;
  await until(`${pack} run`, async () => {
    const info = (await api("GET", `/jobs/${started.id ?? started}`)).items[0];
    failed = info.stats.tasks.failed;
    return info.status.state === "finished";
  });
  // Cribl can save the state up to about a second after the run finishes. Scheduled runs are further apart than that.
  await sleep(1500);
  return failed;
}

export async function savedState(pack: string, job: string): Promise<Record<string, any>> {
  return (await api("GET", `/p/${pack}/lib/jobs/${job}`)).items[0].savedState?.restCollectorState?.data ?? {};
}

/** Everything the Destination has sent, as Splunk HEC would receive it. */
export async function received(): Promise<any[]> {
  const text = await $`${cli} exec ${cribl} curl -sS http://127.0.0.1:18088/`.text();
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** Files under Cribl's job state and logs that contain the text. */
export async function onDisk(text: string): Promise<string[]> {
  const found = await $`${cli} exec ${cribl} grep -rl ${text} /opt/cribl/state/jobs /opt/cribl/log`.quiet().nothrow().text();
  return found.split("\n").filter(Boolean);
}
