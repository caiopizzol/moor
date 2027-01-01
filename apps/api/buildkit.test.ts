process.env.MOOR_DB_PATH = ":memory:";

import { BinaryWriter, WireType } from "@bufbuild/protobuf/wire";
import { expect, test } from "bun:test";

const { buildImageStreaming } = await import("./docker");

function message(fields: [number, string | Uint8Array | number][]): Uint8Array {
  const writer = new BinaryWriter();
  for (const [field, value] of fields) {
    if (typeof value === "number") writer.tag(field, WireType.Varint).uint32(value);
    else if (typeof value === "string") writer.tag(field, WireType.LengthDelimited).string(value);
    else writer.tag(field, WireType.LengthDelimited).bytes(value);
  }
  return writer.finish();
}

const step = (digest: string, name: string, done = false): [number, Uint8Array] => [
  1,
  message([
    [1, digest],
    [3, name],
    [5, new Uint8Array()],
    ...(done ? [[6, new Uint8Array()] satisfies [number, Uint8Array]] : []),
  ]),
];

const log = (digest: string, output: string | Uint8Array, stream = 1): [number, Uint8Array] => [
  3,
  message([
    [1, digest],
    [3, stream],
    [4, output],
  ]),
];

async function build(...traces: [number, Uint8Array][][]): Promise<string[]> {
  const lines: string[] = [];
  const frames = traces.map((trace) =>
    JSON.stringify({
      id: "moby.buildkit.trace",
      aux: Buffer.from(message(trace)).toString("base64"),
    }),
  );
  await buildImageStreaming(
    "https://github.com/acme/app",
    "main",
    "Dockerfile",
    "app",
    (line) => lines.push(line),
    false,
    undefined,
    async () => new Response(frames.join("\n")),
    async () => ({ id: "session", close: () => {} }),
  );
  return lines;
}

test("redacts a credentialed URL that BuildKit splits across two records", async () => {
  const lines = await build(
    [step("a", "RUN fetch"), log("a", "cloning https://user:secret")],
    [log("a", "@github.com/acme/private\n")],
  );
  expect(lines).toEqual(["RUN fetch\n", "cloning https://github.com/acme/private\n"]);
});

test("keeps characters and lines whole when parallel steps interleave", async () => {
  const cafe = Buffer.from("café\n");
  const lines = await build(
    [step("a", "RUN one"), step("b", "RUN two"), log("a", cafe.subarray(0, 4))],
    [log("b", "other\n"), log("a", "warned\n", 2)],
    [log("a", cafe.subarray(4))],
  );
  expect(lines).toEqual(["RUN one\nRUN two\n", "other\nwarned\n", "café\n"]);
});

test("prints an unfinished last line when its step completes or the build ends", async () => {
  const lines = await build(
    [step("a", "RUN one"), step("b", "RUN two"), log("b", "still going")],
    [step("a", "RUN one", true), log("a", "no newline")],
  );
  expect(lines).toEqual(["RUN one\nRUN two\n", "no newline\n", "still going\n"]);
});

test("does not hold an endless line in memory or split a URL to release it", async () => {
  const lines = await build(
    [step("a", "RUN dots"), log("a", ".".repeat(70_000) + " https://user:sec")],
    [log("a", "ret@github.com/acme/private\n")],
  );
  expect(lines).toEqual([
    "RUN dots\n" + ".".repeat(70_000) + " ",
    "https://github.com/acme/private\n",
  ]);
});

test("releases an endless line that has no spaces after the last finished one", async () => {
  const dots = ".".repeat(70_000);
  const lines = await build([step("a", "RUN dots"), log("a", "first line\n" + dots)]);
  expect(lines).toEqual(["RUN dots\nfirst line\n" + dots]);
});

test("prints separate steps that share a name", async () => {
  const lines = await build(
    [step("a", "RUN make"), step("b", "RUN make")],
    [step("a", "RUN make")],
  );
  expect(lines).toEqual(["RUN make\nRUN make\n"]);
});
