// Fixes a stack overflow in @nextjournal/clojure-mode 0.3.x's selection
// history (dist/nextjournal/clojure_mode/extensions/selection_history.mjs).
//
// The history is a StateField updated on every transaction. Each selection
// change that has something selected and does not change the document pushes
// onto it with squint's lazy `cons` / `drop`, which wrap the previous sequence
// instead of copying it. After a few thousand such transactions (structural
// selections, halo moves) reading the field recurses once per entry and
// throws "Maximum call stack size exceeded" from every transaction, so the
// editor stops responding to cursor moves until the page is reloaded.
//
// The rewrite keeps the history as a plain array capped at MAX_ENTRIES. Only
// the newest entries are ever read (`selection_return` reads the second).
// The module is not exported by the package, so it is fixed in place at
// build time; each replacement must match exactly once, so a clojure-mode
// upgrade that changes this code fails the build instead of silently
// dropping the fix.

export const MAX_ENTRIES = 100;

const MODULE_PATH = /@nextjournal[\\/]clojure-mode[\\/]dist[\\/]nextjournal[\\/]clojure_mode[\\/]extensions[\\/]selection_history\.mjs$/;

const SINGLE = '({ "selection": selection6, "event": u.get_user_event_annotation(tr4) })';

const REPLACEMENTS = [
  {
    from: 'return squint_core.list(({ "selection": state.selection }));',
    to: 'return [({ "selection": state.selection })];',
    count: 1,
  },
  {
    from: `return squint_core.list(${SINGLE});`,
    to: `return [${SINGLE}];`,
    count: 2,
  },
  {
    from: 'return squint_core.cons(squint_core.assoc(f16, "prev-event", squint_core.get(squint_core.first(stack), "event")), more17);',
    to: `return [squint_core.assoc(f16, "prev-event", squint_core.get(squint_core.first(stack), "event")), ...Array.from(more17 ?? [])].slice(0, ${MAX_ENTRIES});`,
    count: 1,
  },
  {
    from: `return squint_core.cons(${SINGLE}, stack);`,
    to: `return [${SINGLE}, ...Array.from(stack ?? [])].slice(0, ${MAX_ENTRIES});`,
    count: 1,
  },
];

/** Rewrite the selection-history module source. Throws if it has changed. */
export function fixSelectionHistorySource(code) {
  let out = code;
  for (const { from, to, count } of REPLACEMENTS) {
    const found = out.split(from).length - 1;
    if (found !== count) {
      throw new Error(
        `clojure-mode selection history fix: expected ${count} match(es) of ` +
          `${JSON.stringify(from.slice(0, 60))}..., found ${found}. ` +
          "clojure-mode has changed; update scripts/viteClojureModeSelectionHistoryFix.mjs.",
      );
    }
    out = out.split(from).join(to);
  }
  return out;
}

/** Vite plugin applying the fix when the module is bundled. */
export function clojureModeSelectionHistoryFix() {
  return {
    name: "clojure-mode-selection-history-fix",
    enforce: "pre",
    transform(code, id) {
      if (!MODULE_PATH.test(id.split("?")[0])) return null;
      return { code: fixSelectionHistorySource(code), map: null };
    },
  };
}
