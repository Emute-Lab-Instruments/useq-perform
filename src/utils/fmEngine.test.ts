// fm (slow two-operator FM function generator) through the real WASM engine:
// the starter snippets and reference examples must evaluate, and the output
// must match the MEMLNaut Elysiamorfs fmPair formula.

import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import { createNodeWitnessEngine, wasmArtefactsAvailable } from "../lib/witness/nodeEngine.testkit.ts";
import { parseEvalResult } from "../lib/witness/runner.ts";
import type { WitnessEngine } from "../lib/witness/types.ts";
import { STARTER_SNIPPETS } from "./snippetStore.ts";

const REFERENCE_PATH = path.resolve(__dirname, "../../assets/modulisp_reference_data.json");

/** Elysiamorfs fmPair (feedback 0), normalised to [0, 1]. */
function referenceFm(carrier: number, modulator: number, index: number, phase: number): number {
  const frac = (x: number) => x - Math.floor(x);
  const mod = Math.sin(2 * Math.PI * frac(phase * modulator));
  const out = Math.sin(2 * Math.PI * frac(phase * carrier + index * mod));
  return (out + 1) * 0.5;
}

/** Split a snippet into its top-level forms, dropping `;;` comment lines. */
function topLevelForms(code: string): string[] {
  return code
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith(";"));
}

/** Drop a trailing `;; comment` from a reference example. */
function stripComment(example: string): string {
  const at = example.indexOf(";;");
  return (at === -1 ? example : example.slice(0, at)).trim();
}

describe.skipIf(!wasmArtefactsAvailable())("fm through the WASM engine", () => {
  let engine: WitnessEngine;

  beforeAll(async () => {
    engine = await createNodeWitnessEngine();
  });

  const evaluateOk = (code: string) => {
    const result = parseEvalResult(engine.evaluate(code));
    expect(result.ok, `${code} -> ${result.text}`).toBe(true);
  };

  it("evaluates every fm starter snippet", async () => {
    const fmSnippets = STARTER_SNIPPETS.filter((snippet) => snippet.tags.includes("fm"));
    expect(fmSnippets.length).toBeGreaterThan(0);
    for (const snippet of fmSnippets) {
      await engine.reset();
      for (const form of topLevelForms(snippet.code)) evaluateOk(form);
    }
  });

  it("evaluates every fm reference example", async () => {
    const data = JSON.parse(fs.readFileSync(REFERENCE_PATH, "utf8"));
    const fm = data.operators.find((operator: { name: string }) => operator.name === "fm");
    expect(fm?.examples?.length).toBeGreaterThan(0);
    for (const example of fm.examples as string[]) {
      await engine.reset();
      evaluateOk(`(a1 ${stripComment(example)})`);
    }
  });

  it("matches the Elysiamorfs formula, unipolar and bipolar", async () => {
    await engine.reset();
    evaluateOk("(a1 (fm 0.1 0.2 2 0.3))");
    evaluateOk("(a2 (b/fm 0.125 0.25 4 0.77))");
    expect(engine.sampleOutput("a1", 0)).toBeCloseTo(referenceFm(0.1, 0.2, 2, 0.3), 5);
    expect(engine.sampleOutput("a2", 0)).toBeCloseTo(referenceFm(0.125, 0.25, 4, 0.77) * 2 - 1, 5);
  });
});
