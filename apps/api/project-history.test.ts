process.env.MOOR_DB_PATH = ":memory:";

import { describe, expect, test } from "bun:test";

const { default: db, requireRow } = await import("./db");
const { ingestDockerEvent } = await import("./docker-events");
const { appendProjectEvent } = await import("./project-events");
const { deriveHistory, getProjectHistory } = await import("./project-history");
const { LABEL_PROJECT_ID } = await import("./docker");

import type { ProjectEventRow, ResourceSampleRow } from "./project-history";

function sample(over: Partial<ResourceSampleRow>): ResourceSampleRow {
  return {
    container_id: "c1",
    sampled_at_ms: 0,
    status: "running",
    cpu_total_ns: null,
    cpu_system_ns: null,
    online_cpus: null,
    mem_bytes: null,
    mem_limit_bytes: null,
    net_rx_bytes: null,
    net_tx_bytes: null,
    blk_read_bytes: null,
    blk_write_bytes: null,
    pids: null,
    ...over,
  };
}

describe("deriveHistory — CPU", () => {
  test("averages CPU across the inter-sample interval from cumulative counters", () => {
    const samples = [
      sample({ sampled_at_ms: 0, cpu_total_ns: 100, cpu_system_ns: 1000, online_cpus: 1 }),
      sample({ sampled_at_ms: 60_000, cpu_total_ns: 105, cpu_system_ns: 1010, online_cpus: 1 }),
    ];
    const { samples: d } = deriveHistory(samples, []);
    expect(d).toMatchObject([{ cpu_percent: null }, { cpu_percent: 50 }]);
  });

  test("first sample and post-reset yield null CPU, not a spike", () => {
    const samples = [
      sample({
        sampled_at_ms: 0,
        container_id: "c1",
        cpu_total_ns: 900,
        cpu_system_ns: 1000,
        online_cpus: 1,
      }),

      sample({
        sampled_at_ms: 60_000,
        container_id: "c2",
        cpu_total_ns: 5,
        cpu_system_ns: 10,
        online_cpus: 1,
      }),
    ];
    const { samples: d } = deriveHistory(samples, []);
    expect(d).toMatchObject([{ cpu_percent: null }, { cpu_percent: null }]);
  });
});

describe("deriveHistory — rates and resets", () => {
  test("network/block emitted as per-second rates over the interval", () => {
    const samples = [
      sample({ sampled_at_ms: 0, net_rx_bytes: 1000, blk_read_bytes: 500 }),
      sample({ sampled_at_ms: 10_000, net_rx_bytes: 3000, blk_read_bytes: 1500 }),
    ];
    const { samples: d } = deriveHistory(samples, []);
    expect(d).toMatchObject([{}, { net_rx_rate: 200, blk_read_rate: 100 }]);
  });

  test("counter going backwards (reset) -> null rate, not negative", () => {
    const samples = [
      sample({ sampled_at_ms: 0, container_id: "c1", net_rx_bytes: 5000 }),
      sample({ sampled_at_ms: 10_000, container_id: "c1", net_rx_bytes: 100 }),
    ];
    const { samples: d } = deriveHistory(samples, []);
    expect(d).toMatchObject([{}, { net_rx_rate: null }]);
  });

  test("not-running sample carries null metrics (honest gap)", () => {
    const samples = [
      sample({ sampled_at_ms: 0, status: "running", mem_bytes: 100 }),
      sample({ sampled_at_ms: 60_000, status: "stopped", mem_bytes: null }),
    ];
    const { samples: d } = deriveHistory(samples, []);
    expect(d).toMatchObject([{}, { mem_bytes: null, cpu_percent: null }]);
  });
});

describe("deriveHistory — summary", () => {
  test("aggregates CPU avg/max, mem max, net totals, and event counts", () => {
    const samples = [
      sample({
        sampled_at_ms: 0,
        cpu_total_ns: 0,
        cpu_system_ns: 0,
        online_cpus: 1,
        mem_bytes: 100,
        net_rx_bytes: 0,
      }),
      sample({
        sampled_at_ms: 60_000,
        cpu_total_ns: 2,
        cpu_system_ns: 10,
        online_cpus: 1,
        mem_bytes: 300,
        net_rx_bytes: 500,
      }),
      sample({
        sampled_at_ms: 120_000,
        cpu_total_ns: 6,
        cpu_system_ns: 20,
        online_cpus: 1,
        mem_bytes: 200,
        net_rx_bytes: 900,
      }),
    ];
    const events: ProjectEventRow[] = [
      {
        occurred_at_ms: 10,
        source: "docker_event",
        action: "oom",
        container_id: "c1",
        time_nano: 1,
      },
      {
        occurred_at_ms: 20,
        source: "docker_event",
        action: "die",
        container_id: "c1",
        time_nano: 2,
      },
      {
        occurred_at_ms: 30,
        source: "docker_event",
        action: "oom",
        container_id: "c1",
        time_nano: 3,
      },
    ];
    const { summary } = deriveHistory(samples, events, true);
    expect(summary.sample_count).toBe(3);
    expect(summary.running_sample_count).toBe(3);
    expect(summary.cpu_percent_max).toBe(40);
    expect(summary.mem_bytes_max).toBe(300);
    expect(summary.net_rx_bytes_total).toBe(900);
    expect(summary.event_counts.oom).toBe(2);
    expect(summary.event_counts.die).toBe(1);
    expect(summary.has_gap).toBe(true);
  });
});

test("a crash recorded from Docker keeps its exit code in the project history", () => {
  const { id } = requireRow(
    db
      .query<{ id: number }, []>(
        "INSERT INTO projects (name, container_id) VALUES ('crashed', 'c9') RETURNING id",
      )
      .get(),
  );
  const event = (Action: string, second: number, Attributes: Record<string, string>) =>
    ingestDockerEvent({
      Type: "container",
      Action,
      Actor: { ID: "c9", Attributes },
      timeNano: second * 1e9,
    });
  event("die", 1, { exitCode: "137", [LABEL_PROJECT_ID]: String(id) });
  event("start", 2, { [LABEL_PROJECT_ID]: String(id) });

  expect(getProjectHistory(id, 0, 10_000)?.events).toMatchObject([
    { action: "die", exit_code: 137 },
    { action: "start", exit_code: null },
  ]);
  db.query("DELETE FROM projects WHERE id = ?").run(id);
});

test.each([
  null,
  "not json",
  "{}",
  '{"Actor":{"Attributes":{"exitCode":""}}}',
  '{"Actor":{"Attributes":{"exitCode":"unknown"}}}',
  '{"Actor":{"Attributes":{"exitCode":"137abc"}}}',
])("a crash stored with %p has no exit code instead of a clean exit", (raw) => {
  const { id } = requireRow(
    db
      .query<{ id: number }, []>("INSERT INTO projects (name) VALUES ('unreadable') RETURNING id")
      .get(),
  );
  appendProjectEvent({
    projectId: id,
    containerId: "c10",
    source: "docker_event",
    action: "die",
    occurredAtMs: 1,
    raw,
  });

  expect(getProjectHistory(id, 0, 10)?.events).toMatchObject([{ action: "die", exit_code: null }]);
  db.query("DELETE FROM projects WHERE id = ?").run(id);
});
