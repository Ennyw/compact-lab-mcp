import fs from "node:fs";
import path from "node:path";
import type { CircuitStatsResult } from "./stats.js";

/**
 * Interop with the `zk-budget.json` format used by
 * `@nite-framework/nite-zk-profiler` (`nite-zk`):
 *
 *   {
 *     "toolchain": "0.31.x",
 *     "circuits": { "proveMembership": { "maxK": 16 } }
 *   }
 *
 * and the per-contract layout `nite-zk save` has written since 0.2.0, keyed by
 * source path relative to the budget file:
 *
 *   {
 *     "contracts": { "src/pool.compact": { "circuits": { "deposit": { "maxK": 14 } } } }
 *   }
 *
 * Compact Lab deliberately does not re-implement nite-zk's cost model: it reads
 * the same declared ceilings and enforces them per circuit.
 */
export interface BudgetCircuit {
  maxK: number;
}

export interface ParsedBudget {
  /** Where the budget came from (path or label), for reports. */
  label: string;
  toolchain?: string;
  circuits: Map<string, BudgetCircuit>;
  warnings: string[];
}

export class BudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetError";
  }
}

export interface BudgetViolation {
  circuit: string;
  maxK: number;
  /** Null when k could not be measured, which also fails the budget. */
  actualK: number | null;
  message: string;
}

export interface BudgetGateResult {
  ok: boolean;
  budget: string;
  toolchain: string | null;
  declared: Array<{ circuit: string; maxK: number }>;
  violations: BudgetViolation[];
  notes: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asMaxK(value: unknown): number | undefined {
  const raw =
    typeof value === "number"
      ? value
      : isRecord(value)
        ? (value.maxK ?? value.max_k ?? value.k)
        : undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  if (!Number.isInteger(raw) || raw < 0 || raw > 100) return undefined;
  return raw;
}

export interface ParseBudgetOptions {
  /** Contract being checked; selects its entry in a per-contract budget. */
  sourcePath?: string;
  /** Directories that `contracts` keys may be relative to, in order of preference. */
  baseDirs?: string[];
}

function canonicalPath(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}

/**
 * Pick one contract's circuits from a per-contract budget. A contract is never
 * checked against another contract's ceilings: when the right entry is not
 * clear, this fails instead of guessing.
 */
function selectContract(
  contracts: Record<string, unknown>,
  label: string,
  options: ParseBudgetOptions,
): { circuits: Record<string, unknown>; warnings: string[] } {
  const names = Object.keys(contracts);
  if (names.length === 0) {
    throw new BudgetError(`${label} does not declare any circuit ceilings ("contracts" is empty)`);
  }
  const listed = names.map((name) => `"${name}"`).join(", ");
  const warnings: string[] = [];
  let selected: string | undefined;

  if (options.sourcePath !== undefined) {
    const target = canonicalPath(options.sourcePath);
    for (const baseDir of options.baseDirs ?? [process.cwd()]) {
      selected = names.find(
        (name) =>
          name !== "" &&
          path.relative(canonicalPath(path.resolve(baseDir, name.replaceAll("\\", "/"))), target) === "",
      );
      if (selected !== undefined) break;
    }
    // nite-zk keeps a budget that never recorded its source under an empty key.
    if (selected === undefined && names.includes("")) selected = "";
    if (selected === undefined) {
      throw new BudgetError(
        `${label} has no entry for ${options.sourcePath} (contracts in the budget: ${listed})`,
      );
    }
  } else if (names.length === 1) {
    selected = names[0]!;
    if (selected !== "") {
      warnings.push(
        `no source file was given, so the budget's only contract "${selected}" was used; pass the source to confirm it matches`,
      );
    }
  } else {
    throw new BudgetError(
      `${label} covers ${names.length} contracts (${listed}); pass the contract's source file so the right one is used`,
    );
  }

  const entry = contracts[selected];
  if (!isRecord(entry) || !isRecord(entry.circuits)) {
    throw new BudgetError(`${label} has no "circuits" object for contract "${selected}"`);
  }
  return { circuits: entry.circuits, warnings };
}

/**
 * Parse a nite-zk style budget: the per-contract `contracts` layout, a
 * top-level `circuits` object, or a bare map of circuit -> maxK (or
 * circuit -> { maxK }). Like nite-zk, `contracts` wins when both are present.
 */
export function parseBudget(
  raw: string,
  label = "zk-budget.json",
  options: ParseBudgetOptions = {},
): ParsedBudget {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new BudgetError(
      `${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(parsed)) {
    throw new BudgetError(`${label} must be a JSON object`);
  }

  const warnings: string[] = [];
  const toolchain = typeof parsed.toolchain === "string" ? parsed.toolchain : undefined;
  let source = parsed;
  let isBareMap = false;
  if (isRecord(parsed.contracts)) {
    const selected = selectContract(parsed.contracts, label, options);
    source = selected.circuits;
    warnings.push(...selected.warnings);
  } else if (isRecord(parsed.circuits)) {
    source = parsed.circuits;
  } else {
    isBareMap = true;
  }
  const circuits = new Map<string, BudgetCircuit>();

  for (const [name, value] of Object.entries(source)) {
    if (isBareMap && ["toolchain", "schema", "version", "contracts"].includes(name)) {
      continue;
    }
    const maxK = asMaxK(value);
    if (maxK === undefined) {
      // Skip non-circuit metadata without noise; flag likely circuit entries
      // that declare no usable maxK.
      if (isRecord(value) && ("maxK" in value || "max_k" in value || "k" in value)) {
        warnings.push(`budget entry "${name}" has an invalid maxK (expected an integer 0-100); ignored`);
      }
      continue;
    }
    circuits.set(name, { maxK });
  }

  if (circuits.size === 0) {
    throw new BudgetError(
      `${label} does not declare any circuit ceilings ` +
        `(expected { "circuits": { "<circuit>": { "maxK": <integer> } } })`,
    );
  }

  return {
    label,
    circuits,
    warnings,
    ...(toolchain !== undefined ? { toolchain } : {}),
  };
}

/**
 * Enforce declared per-circuit `maxK` ceilings. A declared circuit whose `k`
 * could not be measured fails the budget: "not checked" must not look like
 * "within budget".
 */
export function evaluateBudget(stats: CircuitStatsResult, budget: ParsedBudget): BudgetGateResult {
  const violations: BudgetViolation[] = [];
  const notes: string[] = [...budget.warnings];
  const statsByName = new Map(stats.circuits.map((circuit) => [circuit.name, circuit]));

  for (const [name, entry] of budget.circuits) {
    const circuit = statsByName.get(name);
    if (!circuit) {
      notes.push(`budget declares circuit "${name}" (maxK ${entry.maxK}) but the contract has no such circuit (stale entry)`);
      continue;
    }
    if (circuit.k === undefined) {
      // Pure circuits produce no proof, so there is nothing to hold to a ceiling.
      if (circuit.proof === false) {
        notes.push(`circuit "${name}" produces no proof, so its budget (maxK ${entry.maxK}) does not apply`);
        continue;
      }
      violations.push({
        circuit: name,
        maxK: entry.maxK,
        actualK: null,
        message:
          `circuit "${name}": k is unknown, so budget maxK ${entry.maxK} cannot be checked; ` +
          "install the matching Compact toolchain or set COMPACT_LAB_ZKIR so k can be measured",
      });
      continue;
    }
    if (circuit.k > entry.maxK) {
      violations.push({
        circuit: name,
        maxK: entry.maxK,
        actualK: circuit.k,
        message: `circuit "${name}": k=${circuit.k} exceeds budget maxK ${entry.maxK}`,
      });
    }
  }

  for (const circuit of stats.circuits) {
    if (!budget.circuits.has(circuit.name)) {
      notes.push(`circuit "${circuit.name}" is not declared in the budget (not enforced)`);
    }
  }

  return {
    ok: violations.length === 0,
    budget: budget.label,
    toolchain: budget.toolchain ?? null,
    declared: [...budget.circuits.entries()].map(([circuit, entry]) => ({ circuit, maxK: entry.maxK })),
    violations,
    notes,
  };
}

export function formatBudgetGateText(gate: BudgetGateResult): string {
  const lines: string[] = [];
  const scope = `${gate.budget}${gate.toolchain ? `, toolchain ${gate.toolchain}` : ""}`;
  if (gate.ok) {
    lines.push(`Budget gate: PASSED (${scope})`);
  } else {
    lines.push(
      `Budget gate: FAILED (${gate.violations.length} violation${gate.violations.length === 1 ? "" : "s"}, ${scope})`,
    );
    for (const violation of gate.violations) lines.push(`  - ${violation.message}`);
  }
  for (const note of gate.notes) lines.push(`  note: ${note}`);
  return lines.join("\n");
}
