/**
 * Unified editor evaluation — one function, multiple strategies.
 *
 * Replaces the four eval functions that previously lived in editorConfig.ts
 * (evalNow, evalToplevel, evalQuantised, softEval).
 */

import type { EditorView } from "@codemirror/view";
import type { EditorState } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { top_level_string } from "@nextjournal/clojure-mode/extensions/eval-region";

import { post } from "../utils/consoleStore.ts";
import {
  dispatchRuntimeCodeEvaluation,
  type RuntimeCodeEvaluationResult,
  type WasmCodeEvaluation,
  type HardwareCodeEvaluation,
} from "../runtime/runtimeCodeEvaluation.ts";
import {
  discoverSlotsAfterEval,
  runBootReconciliation,
  resyncLiveSlotIndexAfterEval,
} from "./liveEditRuntime.ts";

// Editor eval and diagnostics readback are atomic on the active WASM
// runtime port: `evalCodeWithDiagnostics` returns the eval's own
// diagnostics, read inside the same worker handler. A separate
// `readLastDiagnostics` round-trip would race when two evals overlap,
// because the diagnostics slot is global and the second eval clobbers it
// before the first eval's read can see it — see
// `src/runtime/diagnosticReadRace.test.ts`.
//
// The same atomic response carries the versioned synth artefact payload
// (VAL-COMP-013). The eval-to-engine commit pipeline consumes it after
// the editor-state mutations below so the worklet receives the graph
// delta and the Worker producer arms the new epoch (VAL-ENGINE-010).
import { pushDiagnostics, clearDiagnosticsForRange } from "../editors/extensions/diagnostics.ts";
import { getAllManualControlBindings } from "../lib/manualControlState.ts";
import { evalRejectionForNoRuntime, WASM_RUNTIME_NOT_READY_WARNING } from "./noneModeGate.ts";
import { flashEvalHighlight } from "../editors/extensions/evalHighlight.ts";
import { detectAndTrackExpressionEvaluation } from "../editors/extensions/expressionEval.ts";
import { markOutputRunning } from "../utils/outputHealthStore.ts";
import { dispatchInlineResult } from "../editors/extensions/inlineResults.ts";
import type { UseqDiagnostic } from "../contracts/runtimeTypes.ts";
import { getActiveSynthesisService } from "../runtime/activeSynthesisService.ts";
import { getAudioCapabilitySnapshot } from "../runtime/startupContext.ts";
import type { AudioCapabilitySnapshot } from "../contracts/audioCapabilities.ts";
import { findHolePositions, findHoleEnd } from "../lib/holeDetection.ts";
import {
  bindingKeysInText,
  markBindingsSoftPreview,
  clearBindingsSoftPreview,
} from "./hardwareBindingDispatcher.ts";
import {
  buildEvalPayload,
  remapDiagnostics,
  type EvalPayload,
  type ManualControlBinding,
} from "../editors/extensions/stateIdentity/evalPayload.ts";
import type { IdentityMap } from "../editors/extensions/stateIdentity/identityTypes.ts";
import { captureDocumentSnapshot } from "../editors/documentSession.ts";

// ---------------------------------------------------------------------------
// Output assignment detection
// ---------------------------------------------------------------------------

/**
 * Match output assignment forms like `(a1 ...)`, `(d3 ...)`, `(s2 ...)`.
 * Captures the output name (e.g. "a1", "d3") from the head of a list form.
 * Numbers past 8 are accepted: expander modules (uSEQ-Mini8o in VCV Rack)
 * add outputs a9 and up, which only the connected module can compile.
 */
const OUTPUT_ASSIGNMENT_PATTERN = /\(\s*([ads][1-9]\d*)\b/g;

/** Extract all output names assigned in a code string. */
function detectOutputAssignments(code: string): string[] {
  const names: string[] = [];
  OUTPUT_ASSIGNMENT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = OUTPUT_ASSIGNMENT_PATTERN.exec(code)) !== null) {
    const name = match[1];
    if (name && !names.includes(name)) {
      names.push(name);
    }
  }
  return names;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Strategy for code region selection:
 * - `toplevel`   – the top-level form at cursor (quantised eval, no @ prefix)
 * - `expression` – selection if non-empty, otherwise top-level form (@ prefix)
 * - `soft`       – top-level form, WASM-only preview (no module send)
 */
export type EvalStrategy = "toplevel" | "expression" | "soft";

interface EvalContext {
  view: EditorView;
  state: EditorState;
  identities: IdentityMap;
}

// ---------------------------------------------------------------------------
// Region extraction helpers
// ---------------------------------------------------------------------------

function getTopLevelFormRange(state: EditorState): { from: number; to: number } | null {
  if (!(state as any)?.selection) return null;
  const pos = state.selection.main.from;
  const tree = syntaxTree(state);

  let node = tree.resolveInner(pos, 0);
  if (node?.type?.name === "Program") {
    node = tree.resolveInner(pos, 1);
  }
  if (node?.type?.name === "Program") {
    node = tree.resolveInner(pos, -1);
  }

  while (node && node.parent && node.parent.type?.name !== "Program") {
    node = node.parent;
  }

  if (!node || node.type?.name === "Program") return null;
  return { from: node.from, to: node.to };
}

function getSelectionRange(
  state: EditorState,
): { from: number; to: number; text: string } | null {
  if (!state?.selection) return null;
  const main = state.selection.main;
  if (!main || main.empty) return null;
  return { from: main.from, to: main.to, text: state.doc.sliceString(main.from, main.to) };
}

function getToplevelPayload(
  state: EditorState,
  identities: IdentityMap,
  source: EvalPayload["source"] = "toplevel",
): { payload: EvalPayload; range: { from: number; to: number } | null } {
  const range = getTopLevelFormRange(state);
  // Only trust the tree-derived range if it is non-empty; otherwise fall
  // back to top_level_string (the legacy behaviour).
  const effectiveRange = range && range.to > range.from ? range : null;
  const sliceFrom = effectiveRange?.from ?? 0;
  const slice = effectiveRange
    ? state.doc.sliceString(effectiveRange.from, effectiveRange.to)
    : (top_level_string(state) ?? "");
  const payload = buildPayloadFromState(state, identities, slice, sliceFrom, source);
  return { payload, range: effectiveRange };
}

/**
 * Build a unified visible-to-runtime payload from a code slice using the
 * state-identity sidecar installed on the view. The payload's
 * `runtimeCode` carries composed hidden identity injection and
 * manual-control substitution; its `sourceMap` is consumed by
 * {@link evalWasm} and the hardware path to remap diagnostics back to
 * the visible source (VAL-ID-013..022).
 *
 * A view without stateful forms supplies an empty identity map; the same
 * builder still owns manual-control substitution and source mapping.
 */
function buildPayloadFromState(
  state: EditorState,
  identityMap: IdentityMap,
  visibleSlice: string,
  sliceFrom: number,
  source: EvalPayload["source"],
): EvalPayload {
  // Convert the global manual-control bindings to the payload-builder
  // shape (document coordinates).
  const manualBindings: ManualControlBinding[] = getAllManualControlBindings().map((b) => ({
    stick: b.stick,
    slot: b.slot,
    from: b.from,
    to: b.to,
    value: b.value,
    originalText: b.originalText,
    lastSentAt: b.lastSentAt,
    lastSentValue: b.lastSentValue,
  }));

  return buildEvalPayload({
    visibleSlice,
    sliceFrom,
    identityMap,
    state,
    manualBindings,
    source,
  });
}

// ---------------------------------------------------------------------------
// Per-view eval-sequence guard (spec §1.10: "one in-flight eval per editor;
// a slow eval cannot misattribute its output to a later eval")
// ---------------------------------------------------------------------------
//
// Each `evalWasm` call bumps a per-view counter and captures the resulting
// sequence number. When the eval resolves, if the captured number isn't
// still the latest the view has issued, the result is dropped — applying
// it would clobber a fresher eval's effects (diagnostics, inline result,
// output health) with stale state.
//
// Today both the worker and in-process transports happen to deliver
// responses in dispatch order, so the bug rarely manifests. This guard
// makes correctness independent of transport ordering, satisfying the
// spec contract regardless of future engine changes (parallel workers,
// cancellation, etc.).
const viewEvalSeq = new WeakMap<EditorView, number>();
type WasmEvaluationWithAuthority = WasmCodeEvaluation & {
  diagnosticAuthority: RuntimeCodeEvaluationResult["diagnosticAuthority"];
  /** The module's response when it is the diagnostic authority. */
  hardwareValue?: HardwareCodeEvaluation;
};

/** True when the module rejected the code (failure or any error diagnostic). */
function hardwareRejected(response: HardwareCodeEvaluation): boolean {
  return response.success === false
    || (response.diagnostics ?? []).some((d) => d.severity === "error");
}

/** Console text for an error diagnostic: message, suggestion, example. */
function formatErrorForConsole(d: UseqDiagnostic): string {
  const parts = [d.message];
  if (d.suggestion) parts.push(d.suggestion);
  if (d.example) parts.push(`Example: ${d.example}`);
  return parts.join("\n");
}

function nextEvalSeq(view: EditorView): number {
  const next = (viewEvalSeq.get(view) ?? 0) + 1;
  viewEvalSeq.set(view, next);
  return next;
}

function isLatestEvalSeq(view: EditorView, seq: number): boolean {
  return viewEvalSeq.get(view) === seq;
}

/**
 * runtime-modes.md §1.10: the app must never silently drop an eval. When the
 * fanned-out outcome carries NEITHER leg — e.g. wasm mode while the Worker
 * runtime is still loading (`capabilities().available` false until load) and
 * no hardware leg is active — both legs resolve null and the eval highlight
 * would flash with no user-visible feedback. Post the §1.10-style warning.
 *
 * Outcomes where a leg exists are surfaced by their own paths: a fulfilled
 * WASM leg through evalWasm's inline result/diagnostics, a hardware leg
 * through the hardware diagnostics readback, WASM rejection through
 * evalWasm's `.catch`. Hardware-only normal evals (wasm leg null, hardware
 * fulfilled) are delivery per code-evaluation.md §1.2.1 and stay silent;
 * soft evals report inline via evalWasm's preview branch, so only the two
 * normal dispatch sites attach this guard.
 */
function warnWhenEvalHasNoRuntimeLeg(
  evaluation: Promise<RuntimeCodeEvaluationResult>,
): void {
  void evaluation.then((outcome) => {
    if (!outcome.wasm && !outcome.hardware) {
      post(WASM_RUNTIME_NOT_READY_WARNING, "warn");
    }
  });
}

// ---------------------------------------------------------------------------
// WASM evaluation helper
// ---------------------------------------------------------------------------

function evalWasm(
  code: string,
  opts: {
    isImmediate: boolean;
    isPreview: boolean;
    view?: EditorView;
    /** Character offset in the document where this code starts */
    docOffset?: number;
    /** Range in the document that this eval covers */
    range?: { from: number; to: number };
    /**
     * Source map from the unified payload builder. When provided,
     * runtime-coordinate diagnostics are remapped back to visible-slice
     * coordinates before being pushed to the editor (state-identity.md
     * §7.5, §12.4; VAL-ID-017, VAL-ID-018, VAL-ID-019).
     */
    sourceMap?: EvalPayload["sourceMap"];
  },
  evaluation: Promise<WasmEvaluationWithAuthority | null>,
): Promise<{ text: string; isError: boolean; pos: number }> {
  const wasmCode = opts.isImmediate ? code.slice(1) : code;
  const evalPos = opts.view ? opts.view.state.selection.main.from : 0;
  const docOffset = opts.docOffset ?? 0;
  const rangeFrom = opts.range?.from ?? 0;
  const rangeTo = opts.range?.to ?? (opts.view?.state.doc.length ?? 0);
  const view = opts.view;
  const seq = view ? nextEvalSeq(view) : 0;
  const isStale = () => view !== undefined && !isLatestEvalSeq(view, seq);

  return evaluation
    .then(async (wasmResult) => {
      if (!wasmResult) {
        const unavailable = opts.isPreview
          ? "Soft eval unavailable: the WASM runtime is not ready."
          : "";
        return { text: unavailable, isError: opts.isPreview, pos: evalPos };
      }
      const { result, diagnostics, synthArtifacts } = wasmResult;
      // A newer eval has been dispatched on this view since we started.
      // Drop our result so we don't clobber the fresher eval's effects.
      // Empty `text` makes the outer `.then`'s `dispatchInlineResult` a
      // no-op, and we skip every editor-state mutation below.
      if (isStale()) {
        return { text: "", isError: false, pos: evalPos };
      }
      const output = typeof result === "string" ? result : String(result ?? "");
      const trimmed = output.trim();
      const hasErrors = diagnostics.some((d) => d.severity === "error");
      const isError = hasErrors || trimmed === "{error}" || /^Error:/i.test(trimmed);

      // Remap runtime-coordinate diagnostics back to visible-slice
      // coordinates through the unified source map (state-identity.md
      // §7.5, §12.4). When no source map is supplied (legacy paths or
      // identity sidecar not installed), diagnostics pass through
      // unchanged at runtime offsets.
      const remappedDiagnostics: UseqDiagnostic[] = opts.sourceMap
        ? remapDiagnostics(diagnostics, opts.sourceMap, docOffset) as UseqDiagnostic[]
        : diagnostics;

      if (opts.view && wasmResult.diagnosticAuthority !== "hardware") {
        if (remappedDiagnostics.length > 0) {
          // `pushDiagnostics` adds `docOffset` to each diagnostic's
          // start/end. We already incorporated the offset via
          // `remapDiagnostics(..., docOffset)`, so pass 0 here.
          pushDiagnostics(opts.view, remappedDiagnostics, 0, rangeFrom, rangeTo);
        } else if (isError) {
          // Some WASM failure paths return text without an ABI diagnostic.
          // Preserve the normal inline diagnostic + console error contract.
          pushDiagnostics(opts.view, [{
            start: 0,
            end: 0,
            severity: "error",
            message: trimmed || "Evaluation failed",
          }], 0, rangeFrom, rangeTo);
        } else {
          // Only clear diagnostics for the range we just eval'd successfully
          clearDiagnosticsForRange(opts.view, rangeFrom, rangeTo);
        }
      }

      if (trimmed.length > 0 && import.meta.env.DEV) {
        console.log(`[modulisp] ${wasmCode.trim()}  →  ${trimmed}`);
      }

      // Check if diagnostics indicate an error
      const hasRemappedErrors = remappedDiagnostics.some(
        (d) => d.severity === "error",
      );

      // Show first error message inline instead of "{error}"
      const displayText =
        hasRemappedErrors && remappedDiagnostics.length > 0
          ? remappedDiagnostics[0].message
          : trimmed;
      const failed = hasRemappedErrors || trimmed === "{error}" || /^Error:/i.test(trimmed);

      // code-evaluation.md §1.2: a fulfilled hardware response is
      // authoritative for output health and diagnostics. The WASM shadow
      // can reject code the module accepts (e.g. expander outputs a9+), so
      // its errors must not reach the console, the inline result or output
      // health; the hardware leg reports those (json-protocol console line,
      // applyAuthoritativeHardwareDiagnostics).
      const wasmAuthoritative = wasmResult.diagnosticAuthority !== "hardware";

      if (!opts.isPreview && wasmAuthoritative) {
        // MAIN §2.1: a failed eval must surface BOTH an inline diagnostic
        // and a console message; the inline path above shows the diagnostic
        // in-editor, so mirror the first error onto the console — the
        // canonical chronological surface for eval errors (console.md §1.7).
        // §2.7: the console line carries plain-language message + suggestion
        // (+ example), matching the inline lint text (diagnostics.ts
        // formatMessage). Only the resolved path runs here; the `.catch`
        // path posts on its own and stale evals returned early above, so no
        // single eval double-posts.
        if (hasRemappedErrors) {
          const firstError =
            remappedDiagnostics.find((d) => d.severity === "error") ??
            remappedDiagnostics[0];
          post(formatErrorForConsole(firstError), "error");
        } else if (/^Error:/i.test(trimmed)) {
          post(trimmed, "error");
        }

        if (!failed) {
          for (const outputName of detectOutputAssignments(wasmCode)) {
            markOutputRunning(outputName);
          }
        }
      }

      if (!opts.isPreview) {

        // After successful eval, discover live-edit slots allocated by WASM.
        // Fire-and-forget: slot discovery is non-blocking and non-critical.
        if (!failed && opts.view) {
          discoverSlotsAfterEval(opts.view).catch(() => {});
          // wire-protocol.md §6.5/§11.1: eval re-allocates the device live-slot
          // table, so invalidate the §6.5 binary INPUT_SET id→index map and
          // re-sync it from a fresh get-state. Without this, manual-control
          // scrubs would silently write to a STALE slot on the hardware.
          resyncLiveSlotIndexAfterEval();
          // §7.3 trigger 3: boot-time reconciliation after first successful eval.
          runBootReconciliation(opts.view);
        }

        // VAL-ENGINE-010: feed the atomic synth artefact payload into the
        // engine commit pipeline. The synthesis service diffs the
        // declarations by stable identity, allocates a fresh program
        // epoch, posts the ordered worklet delta messages, and arms the
        // Worker producer. Soft/preview evals never reach this path.
        // Failed evals (VAL-ENGINE-015) and superseded responses
        // (VAL-ENGINE-013) are rejected inside the service before any
        // engine mutation, so this call is always safe.
        if (synthArtifacts) {
          const synthService = getActiveSynthesisService();
          if (synthService) {
            try {
              void synthService.commitSynthArtifacts(synthArtifacts, hasErrors).catch(() => {
                // Fatal contract failures are already represented in eval
                // diagnostics/engine telemetry; never surface an unhandled
                // rejection from the asynchronous prepare transaction.
              });
            } catch {
              // The service throws on fatal ABI/NodeDef mismatch; these
              // surface through devmode telemetry rather than crashing
              // the editor. The diagnostic is already visible from the
              // eval response.
            }
          }

          // VAL-HOST-008/009: when audio capability is unavailable, a
          // valid synth form still compiles, but the user needs a
          // visible in-editor explanation that browser playback is
          // disabled. Push exactly one informational diagnostic on the
          // synth range. `pushDiagnostics` clears the range first then
          // adds the new diagnostic set, so repeated successful evals
          // deduplicate instead of accumulating duplicates. When audio
          // is capable, no capability diagnostic is added and the
          // clear-on-push behaviour removes any stale one from a prior
          // incapable eval (e.g. after a hosting migration).
          //
          // The capability source preference is: the active synthesis
          // service's telemetry snapshot (most up-to-date, includes any
          // runtime fallbacks) → the bootstrap audio-capability
          // snapshot exposed by `startupContext` (always available in
          // devmode and in any page that ran `examineEnvironment`). The
          // fallback is required because the synthesis service is NOT
          // constructed when `audioCapable === false` (see
          // `bootstrap.ts` §2c), so without it the diagnostic would
          // never appear in exactly the degraded profile VAL-HOST-008
          // requires it to appear in.
          if (opts.view && !failed && /\(\s*synth(?:\s|\))/i.test(wasmCode)) {
            const synthServiceForCapability =
              synthService ?? getActiveSynthesisService();
            const bootstrapCapabilities =
              synthServiceForCapability?.telemetry?.capabilities ??
              getAudioCapabilitySnapshot();
            pushCapabilityInfoDiagnostic(
              opts.view,
              synthServiceForCapability,
              bootstrapCapabilities,
              rangeFrom,
              rangeTo,
            );
          }
        }
      }

      const hw = wasmResult.hardwareValue;
      if (!opts.isPreview && !wasmAuthoritative && hw) {
        // The module's verdict replaces the shadow's wherever they differ.
        if (hardwareRejected(hw)) {
          const firstError = (hw.diagnostics ?? []).find((d) => d.severity === "error");
          const message = firstError?.message
            ?? (hw.error || hw.result || "Evaluation failed");
          post(firstError ? formatErrorForConsole(firstError) : message, "error");
          return { text: message, isError: true, pos: evalPos };
        }
        if (failed) {
          // Code only the module understands (e.g. expander outputs a9+).
          return { text: hw.result?.trim() || "ok", isError: false, pos: evalPos };
        }
      }

      return { text: displayText, isError, pos: evalPos };
    })
    .catch((error: unknown) => {
      // A stale failed eval should not surface its error to the user —
      // the newer eval owns the editor state now.
      if (isStale()) {
        return { text: "", isError: false, pos: evalPos };
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[modulisp] eval error: ${message}`);
      if (opts.isPreview) {
        post(message, "error");
      } else {
        console.error("uSEQ WASM interpreter evaluation failed", error);
      }
      return { text: message, isError: true, pos: evalPos };
    });
}

function wasmOutcome(
  evaluation: Promise<RuntimeCodeEvaluationResult>,
): Promise<WasmEvaluationWithAuthority | null> {
  return evaluation.then((result) => {
    if (!result.wasm) return null;
    if (result.wasm.status === "rejected") throw result.wasm.error;
    return {
      ...result.wasm.value,
      diagnosticAuthority: result.diagnosticAuthority,
      hardwareValue: result.diagnosticAuthority === "hardware"
        && result.hardware?.status === "fulfilled"
        ? result.hardware.value
        : undefined,
    };
  });
}

function applyAuthoritativeHardwareDiagnostics(
  evaluation: Promise<RuntimeCodeEvaluationResult>,
  view: EditorView | undefined,
  docOffset: number,
  rangeFrom: number,
  rangeTo: number,
  sourceMap: EvalPayload["sourceMap"] | undefined,
  code: string,
): void {
  const seq = view ? viewEvalSeq.get(view) : undefined;
  void evaluation.then((result) => {
    if (result.diagnosticAuthority !== "hardware"
      || result.hardware?.status !== "fulfilled"
      || (view && seq !== undefined && !isLatestEvalSeq(view, seq))) return;
    if (!result.wasm) {
      // A hardware-only eval still reallocates device input slots. Invalidate
      // any index map left from a prior WASM/both session before later scrubs.
      resyncLiveSlotIndexAfterEval();
    }
    if (!hardwareRejected(result.hardware.value)) {
      for (const outputName of detectOutputAssignments(code)) {
        markOutputRunning(outputName);
      }
    }
    applyHardwareDiagnostics(
      view,
      result.hardware.value,
      docOffset,
      rangeFrom,
      rangeTo,
      sourceMap,
    );
  });
}

// ---------------------------------------------------------------------------
// Hardware diagnostics readback
// ---------------------------------------------------------------------------
//
// diagnostics.md §5.3: the diagnostic data model is identical on both targets.
// The hardware eval path (`sendTouSEQ` → `sendJsonEval`) returns a `JsonResponse`
// carrying a §5.7 `diagnostics` array. Thread it into the editor with the SAME
// offsets the WASM path uses so hardware-produced diagnostics (or diagnostics
// when WASM is disabled) also drive inline lint. `pushDiagnostics` /
// `addDiagnosticsEffect` dedupe per-range, so pushing on top of the WASM
// shadow's diagnostics is safe; in `both` mode the hardware response arrives
// authoritative and wins for its range.
function applyHardwareDiagnostics(
  view: EditorView | undefined,
  response: unknown,
  docOffset: number,
  rangeFrom: number,
  rangeTo: number,
  sourceMap?: EvalPayload["sourceMap"],
): void {
  if (!view) return;
  const diagnostics = (response as { diagnostics?: UseqDiagnostic[] } | null)
    ?.diagnostics;
  if (!Array.isArray(diagnostics)
    && (response as { success?: boolean } | null)?.success === false) return;
  if (Array.isArray(diagnostics) && diagnostics.length > 0) {
    // Remap hardware diagnostics through the same source map the WASM
    // path uses so both targets anchor to visible ranges
    // (state-identity.md §7.5; VAL-ID-017, VAL-ID-018).
    const remapped: UseqDiagnostic[] = sourceMap
      ? remapDiagnostics(diagnostics, sourceMap, docOffset) as UseqDiagnostic[]
      : diagnostics;
    pushDiagnostics(view, remapped, 0, rangeFrom, rangeTo);
  } else if ((response as { success?: boolean } | null)?.success !== false) {
    // Hardware owns diagnostics for this range in `both` mode as well as in
    // hardware-only mode, so a successful empty set clears prior hardware
    // diagnostics here instead of relying on the WASM shadow.
    clearDiagnosticsForRange(view, rangeFrom, rangeTo);
  }
}

// ---------------------------------------------------------------------------
// Capability informational diagnostic (VAL-HOST-008/009)
// ---------------------------------------------------------------------------

/**
 * Canonical capability-info diagnostic message used by the editor when a
 * successful `synth` eval cannot reach the audio engine because the
 * browser lacks a required audio capability. Surfaced as a single
 * `info`-severity CodeMirror diagnostic on the synth range.
 *
 * Mirrors the actionable reason text published on the engine state
 * channel (see `ENGINE_STATE_REASONS.NO_AUDIO_CAPABILITY`). When the
 * reason changes (capability regained), the diagnostic is removed by
 * the next pushDiagnostics call's clear-on-range behaviour.
 */
const SYNTH_AUDIO_UNAVAILABLE_DIAGNOSTIC_MESSAGE =
  "Synth compiled successfully but browser audio playback is unavailable. See the engine indicator for the missing capability.";

/**
 * Push a single informational diagnostic on the synth range explaining
 * that browser audio playback is unavailable (VAL-HOST-008).
 *
 * Behaviour:
 *   - The capability source is `bootstrapCapabilities` (passed in by
 *     the caller, who prefers the active synthesis service's telemetry
 *     snapshot when one exists and falls back to the bootstrap
 *     `getAudioCapabilitySnapshot()` when no service has been
 *     constructed). This is required because the synthesis service is
 *     NOT constructed when `audioCapable === false`, so without the
 *     fallback the diagnostic would never appear in the exact degraded
 *     profile VAL-HOST-008 describes.
 *   - When `bootstrapCapabilities` is `null` (bootstrap probe did not
 *     run, e.g. very early in init), no diagnostic is added.
 *   - When `bootstrapCapabilities.audioCapable === true`, any
 *     previously-pushed capability diagnostic is cleared by the
 *     `pushDiagnostics` clear-on-range step. No new diagnostic is
 *     added. This lets the editor recover when the user crosses into a
 *     capable hosting setup (e.g. moves from a non-isolated host to the
 *     port-5000 static server with COOP/COEP).
 *   - When `audioCapable === false`, exactly one `info` diagnostic is
 *     pushed. Because `pushDiagnostics` clears the range first,
 *     repeated successful synth evals do not accumulate duplicates
 *     (VAL-HOST-009).
 *
 * The diagnostic lives on the editor range that was just evaluated, so
 * it moves with the form through subsequent edits and is removed when
 * the form is deleted.
 */
function pushCapabilityInfoDiagnostic(
  view: EditorView,
  synthService: ReturnType<typeof getActiveSynthesisService>,
  bootstrapCapabilities: AudioCapabilitySnapshot | null,
  rangeFrom: number,
  rangeTo: number,
): void {
  // Prefer the live service's telemetry snapshot when one exists; it
  // reflects any runtime capability regain/loss since bootstrap. Fall
  // back to the bootstrap probe so the diagnostic still appears when
  // the service was never constructed (the degraded profile).
  const capabilities =
    synthService?.telemetry?.capabilities ?? bootstrapCapabilities;
  if (!capabilities) return;
  if (capabilities.audioCapable) {
    // Pushing an empty diagnostic set on the range clears any prior
    // capability diagnostic (pushDiagnostics clears then adds).
    pushDiagnostics(view, [], 0, rangeFrom, rangeTo);
    return;
  }
  // Build the diagnostic with zero start/end so the diagnostics module
  // maps it onto the full eval range (`pushDiagnostics` semantics).
  const capabilityDiagnostic: UseqDiagnostic = {
    start: 0,
    end: 0,
    severity: "info",
    message: SYNTH_AUDIO_UNAVAILABLE_DIAGNOSTIC_MESSAGE,
  };
  pushDiagnostics(view, [capabilityDiagnostic], 0, rangeFrom, rangeTo);
}

// ---------------------------------------------------------------------------
// Main evaluate function
// ---------------------------------------------------------------------------

/**
 * Evaluate code from the editor using the given strategy.
 *
 * - `"toplevel"` — evaluate top-level form at cursor (no @ prefix, quantised)
 * - `"expression"` — selection if present, otherwise top-level form (@ prefix, immediate)
 * - `"soft"` — preview in WASM only, no send to module
 */
export function evaluate(view: EditorView, strategy: EvalStrategy): boolean {
  const document = captureDocumentSnapshot(view);
  const state = document.state;
  const identities = document.identities;

  // runtime-modes.md §1.10: in `none` mode there is no runtime to evaluate
  // against. The editor still accepts input, but eval is rejected with a
  // user-visible warning — the app must never silently drop the eval.
  const noRuntimeWarning = evalRejectionForNoRuntime();
  if (noRuntimeWarning) {
    post(noRuntimeWarning, "warn");
    return false;
  }

  switch (strategy) {
    case "expression": {
      // Try selection first
      const sel = getSelectionRange(state);
      if (sel) {
        // Per-form eval gate: block selections containing holes
        const holePositions = findHolePositions(sel.text);
        if (holePositions.length > 0) {
          gateFormWithHoles(view, sel.text, sel.from, { from: sel.from, to: sel.to });
          flashEvalHighlight(view, sel.from, sel.to);
          return true;
        }

        // Unified payload builder: composes identity injection + manual
        // control substitution through one source map (VAL-ID-013,
        // VAL-ID-015, VAL-ID-016). The same runtimeCode reaches WASM
        // and hardware; diagnostics are remapped through sourceMap.
        const payload = buildPayloadFromState(
          state,
          identities,
          sel.text,
          sel.from,
          "expression",
        );
        const code = "@" + payload.runtimeCode;
        if (!code.trim()) return false;

        flashEvalHighlight(view, sel.from, sel.to);

        const evaluation = dispatchRuntimeCodeEvaluation({
          code,
          wasmCode: payload.runtimeCode,
        });
        warnWhenEvalHasNoRuntimeLeg(evaluation);
        evalWasm(code, {
          isImmediate: true,
          isPreview: false,
          view,
          docOffset: sel.from,
          range: { from: sel.from, to: sel.to },
          sourceMap: payload.sourceMap,
        }, wasmOutcome(evaluation)).then((result) => {
          if (result.text) {
            dispatchInlineResult(view, result.text, sel.to, result.isError);
          }
        });
        applyAuthoritativeHardwareDiagnostics(
          evaluation,
          view,
          sel.from,
          sel.from,
          sel.to,
          payload.sourceMap,
          payload.runtimeCode,
        );
        return true;
      }
      // Fall through to toplevel with @ prefix
      return evaluateToplevel({ view, state, identities }, "@");
    }

    case "toplevel":
      return evaluateToplevel({ view, state, identities }, "");

    case "soft":
      return evaluateSoft({ view, state, identities });

    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// Hole detection (per-form eval gate)
// ---------------------------------------------------------------------------

/**
 * Check a form for holes and emit diagnostics if any are found.
 * Returns true if holes were found (eval should be skipped).
 */
function gateFormWithHoles(
  view: EditorView,
  formCode: string,
  docOffset: number,
  range: { from: number; to: number },
): boolean {
  const holePositions = findHolePositions(formCode);
  if (holePositions.length === 0) return false;

  // Build diagnostics for each hole position
  const diagnostics: UseqDiagnostic[] = holePositions.map((pos) => {
    const end = findHoleEnd(formCode, pos);
    return {
      start: pos,
      end: end,
      severity: "warning" as const,
      message: "fill this hole first",
    };
  });

  // Push diagnostics to the editor at the correct document offsets
  pushDiagnostics(view, diagnostics, docOffset, range.from, range.to);

  return true;
}

// ---------------------------------------------------------------------------
// Internal strategy implementations
// ---------------------------------------------------------------------------

function evaluateToplevel(ctx: EvalContext, prefix: string): boolean {
  const { view, state, identities } = ctx;
  // Unified payload: composes identity injection + manual control through
  // one source map (VAL-ID-013, VAL-ID-015). The same runtimeCode feeds
  // both WASM and hardware paths; diagnostics are remapped through
  // payload.sourceMap so visible, generated, and overlapping ranges
  // anchor meaningfully (VAL-ID-017, VAL-ID-018).
  const { payload, range } = getToplevelPayload(state, identities, "toplevel");
  const rawCode = payload.visibleSlice;
  const rawRuntimeCode = payload.runtimeCode;

  const code = prefix + rawRuntimeCode;
  const isImmediate = code.startsWith("@");

  const hasView = view && typeof view.dispatch === "function";
  if (hasView) {
    detectAndTrackExpressionEvaluation(view);
  }

  // --- Per-form eval gate: block forms containing holes ---
  if (hasView && range) {
    const gated = gateFormWithHoles(view, rawCode, range.from, range);
    if (gated) {
      // Flash highlight to give feedback that eval was attempted
      const sel = state.selection.main;
      if (!sel.empty) {
        flashEvalHighlight(view, sel.from, sel.to);
      } else {
        flashEvalHighlight(view, undefined, undefined);
      }
      // Do NOT send to WASM or module — fall back to LKG
      return true;
    }
  }

  if (hasView) {
    const sel = state.selection.main;
    if (!sel.empty) {
      flashEvalHighlight(view, sel.from, sel.to);
    } else {
      flashEvalHighlight(view, undefined, undefined);
    }
  }

  const evalPos = range ? range.to : state.selection.main.from;

  const evaluation = dispatchRuntimeCodeEvaluation({
    code,
    wasmCode: rawRuntimeCode,
  });
  warnWhenEvalHasNoRuntimeLeg(evaluation);
  evalWasm(code, {
    isImmediate,
    isPreview: false,
    view,
    docOffset: range?.from ?? 0,
    range: range ?? undefined,
    sourceMap: payload.sourceMap,
  }, wasmOutcome(evaluation)).then((result) => {
    if (hasView && result.text) {
      dispatchInlineResult(view, result.text, evalPos, result.isError);
    }
  });

  // §4.4 binding wasm-preview lifecycle follows actual delivery, not a
  // boot-time URL flag: only a fulfilled hardware eval lifts preview state.
  const bindingKeys = bindingKeysInText(rawCode);
  if (bindingKeys.length > 0) {
    void evaluation.then((result) => {
      // code-evaluation.md §1.2.1: failed or inactive ports do not count as
      // delivery — a hardware leg that resolved with success:false (device
      // rejection or the not-connected envelope) must NOT lift the preview.
      if (result.hardware?.status === "fulfilled"
          && result.hardware.value.success !== false) {
        clearBindingsSoftPreview(bindingKeys);
      } else if (result.wasm?.status === "fulfilled") {
        markBindingsSoftPreview(bindingKeys);
      }
    });
  }

  applyAuthoritativeHardwareDiagnostics(
    evaluation,
    hasView ? view : undefined,
    range?.from ?? 0,
    range?.from ?? 0,
    range?.to ?? state.doc.length,
    payload.sourceMap,
    rawRuntimeCode,
  );

  return true;
}

function evaluateSoft(ctx: EvalContext): boolean {
  const { view, state, identities } = ctx;
  // Soft eval uses the top-level form at cursor (or top_level_string
  // fallback) and reuses the unified payload so the same identity
  // injection + manual-control composition applies (VAL-ID-016:
  // every entry point produces equivalent payloads).
  const range = getTopLevelFormRange(state);
  const visibleSlice = range && range.to > range.from
    ? state.doc.sliceString(range.from, range.to)
    : (top_level_string(state) ?? "");

  if (!visibleSlice || !visibleSlice.trim()) return false;

  // Per-form eval gate: block forms containing holes even for soft eval
  const hasView = view && typeof view.dispatch === "function";
  if (hasView) {
    const holePositions = findHolePositions(visibleSlice);
    if (holePositions.length > 0) {
      // For soft eval, get the range for proper diagnostic positioning
      const holeRange = range ?? { from: 0, to: visibleSlice.length };
      if (range) {
        gateFormWithHoles(view, visibleSlice, range.from, holeRange);
      }
      return true;
    }
  }

  const sliceFrom = range?.from ?? 0;
  const payload = buildPayloadFromState(
    state,
    identities,
    visibleSlice,
    sliceFrom,
    "soft",
  );

  const isImmediate = visibleSlice.startsWith("@");

  // §4.4: a soft eval registers bindings on WASM only — mark them as previews.
  const bindingKeys = bindingKeysInText(visibleSlice);
  if (bindingKeys.length > 0) {
    markBindingsSoftPreview(bindingKeys);
  }

  if (hasView) {
    // Soft eval must not move the rail-active state (expression-gutter.md §2.4):
    // refresh already-visualised expressions but leave last-evaluated untouched.
    detectAndTrackExpressionEvaluation(view, { isPreview: true });
    flashEvalHighlight(view, undefined, undefined, { isPreview: true });
  }

  const evalPos = state.selection.main.from;

  const evaluation = dispatchRuntimeCodeEvaluation({
    code: payload.runtimeCode,
    wasmCode: payload.runtimeCode,
    soft: true,
  });
  evalWasm(payload.runtimeCode, {
    isImmediate,
    isPreview: true,
    view,
    docOffset: sliceFrom,
    range: range ?? undefined,
    sourceMap: payload.sourceMap,
  }, wasmOutcome(evaluation))
    .then((result) => {
      if (hasView && result.text) {
        dispatchInlineResult(view, result.text, evalPos, result.isError);
      }
    });

  return true;
}
