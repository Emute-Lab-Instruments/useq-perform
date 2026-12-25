// shift through the real WASM engine: the amount is in bars, so
// (shift k bar) equals (frac (+ bar k)) at any tempo, and the snippets,
// reference examples and guide previews that use it agree with the engine.

import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { createNodeWitnessEngine, wasmArtefactsAvailable } from "../lib/witness/nodeEngine.testkit.ts";
import { parseEvalResult } from "../lib/witness/runner.ts";
import type { WitnessEngine } from "../lib/witness/types.ts";
import { STARTER_SNIPPETS } from "./snippetStore.ts";

const REFERENCE_PATH = path.resolve(__dirname, "../../assets/modulisp_reference_data.json");

function stripComment(example: string): string {
  const at = example.indexOf(";;");
  return (at === -1 ? example : example.slice(0, at)).trim();
}

describe.skipIf(!wasmArtefactsAvailable())("shift through the WASM engine", () => {
  let engine: WitnessEngine;

  beforeAll(async () => {
    engine = await createNodeWitnessEngine();
  });

  const evaluateOk = (code: string) => {
    const result = parseEvalResult(engine.evaluate(code));
    expect(result.ok, `${code} -> ${result.text}`).toBe(true);
  };

  /** Sample a1 and a2 at the same times and expect them to match. */
  const expectSame = async (a: string, b: string, bpm: number) => {
    await engine.reset();
    evaluateOk(`(set-bpm ${bpm})`);
    evaluateOk(`(a1 ${a})`);
    evaluateOk(`(a2 ${b})`);
    for (const t of [0, 0.3, 0.9, 1.7, 3.1]) {
      const [x, y] = [engine.sampleOutput("a1", t), engine.sampleOutput("a2", t)];
      expect(x, `${a} vs ${b} at t=${t}, ${bpm} bpm`).toBeCloseTo(y, 6);
    }
  };

  it("(shift k bar) equals (frac (+ bar k)) at any tempo", async () => {
    for (const bpm of [60, 120, 137]) {
      await expectSame("(shift 0.25 bar)", "(frac (+ bar 0.25))", bpm);
    }
  });

  it("inside fast, shift is a fraction of the fast cycle (guide previews)", async () => {
    await expectSame("(fast 4 (shift 0.25 bar))", "(frac (+ (fast 4 bar) 0.25))", 120);
  });

  it("offset is still in seconds", async () => {
    await expectSame("(offset 0.5 bar)", "(shift 0.25 bar)", 120);
  });

  it("evaluates the shift snippets and reference examples", async () => {
    for (const snippet of STARTER_SNIPPETS.filter((s) => s.code.includes("(shift"))) {
      await engine.reset();
      for (const form of snippet.code.split("\n").filter((l) => l.trim())) evaluateOk(form);
    }
    const data = JSON.parse(fs.readFileSync(REFERENCE_PATH, "utf8"));
    const entries = Array.isArray(data) ? data : data.operators;
    const shift = entries.find((entry: { name: string }) => entry.name === "shift");
    expect(shift.parameters.map((p: { name: string }) => p.name)).toEqual(["bars", "body"]);
    for (const example of shift.examples as string[]) {
      await engine.reset();
      evaluateOk(`(a1 ${stripComment(example)})`);
    }
  });
});
