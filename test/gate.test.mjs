import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateCostGate, formatCostGateText } from "../dist/lib/gate.js";

function makeStats(circuits, totalsOverride = {}) {
  const list = circuits.map((circuit) => ({
    name: circuit.name,
    pure: false,
    proof: true,
    arguments: [],
    resultType: "[]",
    ...(circuit.k !== undefined ? { k: circuit.k } : {}),
    ...(circuit.rows !== undefined ? { rows: circuit.rows } : {}),
    artifacts: {},
    bytes: {
      proverBytes: circuit.prover,
      verifierBytes: circuit.verifier,
      zkirBytes: circuit.zkir,
      bzkirBytes: 0,
      totalBytes: circuit.prover + circuit.verifier + circuit.zkir,
    },
  }));
  const sum = (pick) => list.reduce((total, circuit) => total + pick(circuit), 0);
  return {
    outputDir: "out",
    compiler: {},
    circuits: list,
    files: [],
    warnings: [],
    totals: {
      circuits: list.length,
      files: 0,
      bytesOnDisk: 0,
      manifestBytes: null,
      proverBytes: sum((circuit) => circuit.bytes.proverBytes),
      verifierBytes: sum((circuit) => circuit.bytes.verifierBytes),
      zkirBytes: sum((circuit) => circuit.bytes.zkirBytes),
      bzkirBytes: 0,
      contractBytes: 0,
      compilerBytes: 0,
      otherBytes: 0,
      okFiles: 0,
      mismatchedFiles: 0,
      missingFiles: 0,
      lfsPointerFiles: 0,
      unlistedFiles: 0,
      ...totalsOverride,
    },
  };
}

function metric(before, after) {
  return { before, after, delta: before !== null && after !== null ? after - before : null };
}

function circuitDelta(name, status, before, after) {
  const b = before ?? { k: null, rows: null, prover: 0, verifier: 0, zkir: 0, total: 0 };
  const a = after ?? { k: null, rows: null, prover: 0, verifier: 0, zkir: 0, total: 0 };
  const total = (c) => c.total ?? c.prover + c.verifier + c.zkir;
  return {
    name,
    status,
    k: metric(before ? b.k : null, after ? a.k : null),
    rows: metric(before ? b.rows : null, after ? a.rows : null),
    proverBytes: metric(b.prover, a.prover),
    verifierBytes: metric(b.verifier, a.verifier),
    zkirBytes: metric(b.zkir, a.zkir),
    totalCircuitBytes: metric(total(b), total(a)),
  };
}

function makeDelta(circuits) {
  return {
    baselineDir: "base",
    compiler: {},
    circuits,
    totals: {
      proverBytes: metric(0, 0),
      verifierBytes: metric(0, 0),
      zkirBytes: metric(0, 0),
      bzkirBytes: metric(0, 0),
      contractBytes: metric(0, 0),
      bytesOnDisk: metric(0, 0),
    },
    unchanged: false,
  };
}

const baseStats = makeStats([
  { name: "increment", k: 11, rows: 1200, prover: 2048, verifier: 512, zkir: 300 },
  { name: "reset", k: 8, rows: 200, prover: 1024, verifier: 256, zkir: 120 },
]);

test("cost gate passes with no thresholds and with thresholds that are met", () => {
  const none = evaluateCostGate(baseStats, undefined, {});
  assert.equal(none.ok, true);
  assert.deepEqual(none.violations, []);
  assert.deepEqual(none.thresholds, { maxK: null, maxProverBytes: null, failOnGrowth: false });

  const met = evaluateCostGate(baseStats, undefined, { maxK: 11, maxProverBytes: 3072 });
  assert.equal(met.ok, true);
  assert.deepEqual(formatCostGateText(met).split("\n"), [
    "Cost gate: PASSED (max-k 11, max-prover-bytes 3.0 KB)",
  ]);
});

test("cost gate reports max-k violations per circuit and fails when k is unknown", () => {
  const result = evaluateCostGate(baseStats, undefined, { maxK: 10 });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.violations.map((violation) => [violation.code, violation.circuit, violation.message]),
    [
      ["max-k", "increment", 'circuit "increment": k=11 exceeds max-k 10'],
    ],
  );

  const partial = makeStats([
    { name: "increment", k: 11, rows: 1200, prover: 2048, verifier: 512, zkir: 300 },
    { name: "unknown", prover: 100, verifier: 50, zkir: 10 },
  ]);
  const withUnknown = evaluateCostGate(partial, undefined, { maxK: 20 });
  assert.equal(withUnknown.ok, false);
  assert.deepEqual(withUnknown.violations.map((violation) => violation.code), ["unknown-k"]);
  assert.match(formatCostGateText(withUnknown), /  - k is unknown for 1 circuit\(s\) \(unknown\), so max-k cannot check them/);

  // A pure circuit produces no proof, so a missing k is not a gap in the check.
  partial.circuits[1].proof = false;
  assert.equal(evaluateCostGate(partial, undefined, { maxK: 20 }).ok, true);
});

test("cost gate enforces max-prover-bytes against the total of all prover keys", () => {
  assert.equal(baseStats.totals.proverBytes, 3072);
  const fail = evaluateCostGate(baseStats, undefined, { maxProverBytes: 3071 });
  assert.equal(fail.ok, false);
  assert.equal(fail.violations.length, 1);
  assert.equal(fail.violations[0].code, "max-prover-bytes");
  assert.match(fail.violations[0].message, /total prover key size 3\.0 KB \(3072 bytes\) exceeds max-prover-bytes 3\.0 KB \(3071 bytes\)/);
  const text = formatCostGateText(fail);
  assert.match(text, /Cost gate: FAILED \(1 violation\)/);
  assert.match(text, /  - total prover key size/);
});

test("fail-on-growth requires a baseline and only counts growth of shared circuits", () => {
  const missing = evaluateCostGate(baseStats, undefined, { failOnGrowth: true });
  assert.equal(missing.ok, false);
  assert.equal(missing.violations[0].code, "missing-baseline");
  assert.match(missing.violations[0].message, /requires a baseline/);

  const grown = makeStats([
    { name: "increment", k: 12, rows: 1500, prover: 4096, verifier: 512, zkir: 450 },
    { name: "reset", k: 8, rows: 200, prover: 1024, verifier: 256, zkir: 120 },
    { name: "extra", k: 9, rows: 300, prover: 500, verifier: 100, zkir: 50 },
  ]);
  const delta = makeDelta([
    circuitDelta(
      "increment",
      "changed",
      { k: 11, rows: 1200, prover: 2048, verifier: 512, zkir: 300 },
      { k: 12, rows: 1500, prover: 4096, verifier: 512, zkir: 450 },
    ),
    circuitDelta(
      "reset",
      "unchanged",
      { k: 8, rows: 200, prover: 1024, verifier: 256, zkir: 120 },
      { k: 8, rows: 200, prover: 1024, verifier: 256, zkir: 120 },
    ),
    circuitDelta("extra", "added", null, { k: 9, rows: 300, prover: 500, verifier: 100, zkir: 50 }),
  ]);
  const result = evaluateCostGate(grown, delta, { failOnGrowth: true });
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.violations.map((violation) => violation.message),
    [
      'circuit "increment": k grew 11 -> 12 (+1)',
      'circuit "increment": rows grew 1200 -> 1500 (+300)',
      'circuit "increment": prover key grew 2.0 KB -> 4.0 KB (+2.0 KB)',
      'circuit "increment": zkir grew 300 B -> 450 B (+150 B)',
    ],
  );
  assert.deepEqual(result.notes, ['circuit "extra" was added (not counted as growth)']);

  const text = formatCostGateText(result);
  assert.match(text, /Cost gate: FAILED \(4 violations\)/);
  assert.match(text, /  - circuit "increment": prover key grew 2\.0 KB -> 4\.0 KB \(\+2\.0 KB\)/);
  assert.match(text, /  note: circuit "extra" was added/);
});

test("fail-on-growth ignores shrinking circuits and flags bzkir-only growth via total bytes", () => {
  const stable = makeStats([{ name: "increment", k: 11, rows: 1200, prover: 2048, verifier: 512, zkir: 300 }]);
  const shrunk = makeDelta([
    circuitDelta(
      "increment",
      "changed",
      { k: 12, rows: 1500, prover: 4096, verifier: 512, zkir: 450 },
      { k: 11, rows: 1200, prover: 2048, verifier: 512, zkir: 300 },
    ),
  ]);
  assert.equal(evaluateCostGate(stable, shrunk, { failOnGrowth: true }).ok, true);

  const bzkirOnly = makeDelta([
    circuitDelta(
      "increment",
      "changed",
      { k: 11, rows: 1200, prover: 2048, verifier: 512, zkir: 300, total: 2940 },
      { k: 11, rows: 1200, prover: 2048, verifier: 512, zkir: 300, total: 2980 },
    ),
  ]);
  const result = evaluateCostGate(stable, bzkirOnly, { failOnGrowth: true });
  assert.equal(result.ok, false);
  assert.deepEqual(result.violations.map((violation) => violation.message), [
    'circuit "increment": circuit artifacts grew 2.9 KB -> 2.9 KB (+40 B)',
  ]);

  const removed = makeDelta([
    circuitDelta("increment", "unchanged", { k: 11, rows: 1200, prover: 2048, verifier: 512, zkir: 300 }, { k: 11, rows: 1200, prover: 2048, verifier: 512, zkir: 300 }),
    circuitDelta("old", "removed", { k: 8, rows: 100, prover: 100, verifier: 50, zkir: 10 }, null),
  ]);
  const withRemoved = evaluateCostGate(stable, removed, { failOnGrowth: true });
  assert.equal(withRemoved.ok, true);
  assert.deepEqual(withRemoved.notes, ['circuit "old" was removed']);
});

test("max-prover-bytes fails when prover keys were never generated", () => {
  const skipZk = makeStats([{ name: "increment", k: 11, rows: 1200, prover: 0, verifier: 0, zkir: 300 }]);
  const result = evaluateCostGate(skipZk, undefined, { maxProverBytes: 5000 });
  assert.equal(result.ok, false);
  assert.deepEqual(result.violations.map((violation) => violation.code), ["missing-prover-keys"]);
});

test("fail-on-growth fails when neither k nor prover keys can be compared", () => {
  const before = { k: null, rows: null, prover: 0, verifier: 0, zkir: 300 };
  const stats = makeStats([{ name: "increment", prover: 0, verifier: 0, zkir: 300 }]);
  const delta = makeDelta([circuitDelta("increment", "unchanged", before, before)]);
  const result = evaluateCostGate(stats, delta, { failOnGrowth: true });
  assert.deepEqual(result.violations.map((violation) => violation.code), ["growth-unverified"]);
});
