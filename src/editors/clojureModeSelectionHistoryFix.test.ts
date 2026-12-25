/**
 * The clojure-mode selection-history fix (scripts/viteClojureModeSelectionHistoryFix.mjs)
 * applies to the installed clojure-mode and stops the history overflowing
 * the stack after many selection changes.
 *
 * The rewritten module is written next to the original (so its relative
 * imports resolve) and loaded from there. The unfixed module is not run:
 * before it overflows it slows quadratically, which takes minutes here.
 */

import { afterAll, describe, expect, it } from "vitest";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { EditorSelection, EditorState, type StateField } from "@codemirror/state";
import {
  MAX_ENTRIES,
  fixSelectionHistorySource,
} from "../../scripts/viteClojureModeSelectionHistoryFix.mjs";

const require = createRequire(import.meta.url);
const pkgMain = require.resolve("@nextjournal/clojure-mode");
const moduleFile = path.join(
  path.dirname(pkgMain),
  "clojure_mode/extensions/selection_history.mjs",
);
const fixedFile = moduleFile.replace(/\.mjs$/, ".fixed-test.mjs");

afterAll(() => rmSync(fixedFile, { force: true }));

type HistoryModule = {
  selection_history_field: StateField<unknown>;
};

async function load(file: string): Promise<HistoryModule> {
  return import(/* @vite-ignore */ pathToFileURL(file).href);
}

// Many selection changes, each with something selected and no edit: the
// pattern that grows the history (alternating so no entry repeats the last).
function selectMany(field: StateField<unknown>, steps: number): EditorState {
  let state = EditorState.create({ doc: "(a1 (sin bar))".repeat(4), extensions: [field] });
  for (let i = 0; i < steps; i++) {
    const from = i % 20;
    state = state.update({ selection: EditorSelection.single(from, from + 3 + (i % 7)) }).state;
  }
  return state;
}

describe("clojure-mode selection history fix", () => {
  it("applies to the installed clojure-mode", () => {
    const fixed = fixSelectionHistorySource(readFileSync(moduleFile, "utf8"));
    expect(fixed).not.toContain("squint_core.list(");
    expect(fixed.split(`.slice(0, ${MAX_ENTRIES})`).length - 1).toBe(2);
  });

  it("keeps the history short and readable after many selection changes", async () => {
    writeFileSync(fixedFile, fixSelectionHistorySource(readFileSync(moduleFile, "utf8")));
    const { selection_history_field } = await load(fixedFile);
    const state = selectMany(selection_history_field, 20000);
    const stack = state.field(selection_history_field) as unknown[];
    expect(Array.isArray(stack)).toBe(true);
    expect(stack.length).toBeLessThanOrEqual(MAX_ENTRIES);
    expect(() => Array.from(stack)).not.toThrow();
  });
});
