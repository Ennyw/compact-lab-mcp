import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { runCli } from "../dist/cli.js";
import { renderReportPage, roomInCircuit, toReportCircuit } from "../dist/lib/report-page.js";

const circuit = (name, k, rows, extra = {}) => ({
  name, pure: false, proof: true, arguments: [], resultType: "[]", artifacts: {},
  bytes: { proverBytes: 0, verifierBytes: 0, zkirBytes: 0, bzkirBytes: 0, totalBytes: 0 },
  ...(k === undefined ? {} : { k, rows }), ...extra,
});

test("a circuit just over half full says how far it is from a smaller proof", () => {
  assert.deepEqual(roomInCircuit(13, 4200), { capacity: 8192, used: 4200 / 8192, cutToHalve: 104 });
});

test("nothing is promised when rows are not what sets k", () => {
  // Measured with Compact 0.38 on examples/raffle.compact: 3,980 rows, yet k is 13.
  assert.equal(roomInCircuit(13, 3980).cutToHalve, null);
  assert.equal(roomInCircuit(13, 4096).cutToHalve, null);
});

test("circuits without a measurement are explained, not drawn as free", () => {
  assert.match(toReportCircuit(circuit("hash", undefined, undefined, { pure: true, proof: false })).note, /makes no proof/);
  assert.equal(toReportCircuit(circuit("vote")).note, "not measured");
});

test("the page is one file, its script parses, and names cannot break out of it", () => {
  const html = renderReportPage("</title><script>alert(1)</script>", { circuits: [circuit("</script><b>", 10, 600)], compiler: { version: "0.38.0" } });
  assert.equal(html.match(/<\/script>/g).length, 1);
  assert.doesNotMatch(html, /(src|href)=|@import|url\(/);
  assert.doesNotThrow(() => new vm.Script(html.match(/<script>([\s\S]*)<\/script>/)[1]));
});

test("report needs exactly one folder and fails on a missing one", async () => {
  assert.equal(await runCli(["report"]), 2);
  const out = path.join(os.tmpdir(), `no-report-${process.pid}.html`);
  assert.equal(await runCli(["report", path.join(os.tmpdir(), "not-a-build"), "--out", out]), 1);
  assert.equal(fs.existsSync(out), false);
});
