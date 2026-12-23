// Purpose: Own the scan engine: evaluate registered signals over an input window.
//
// One scan evaluates every registered definition for every input, returns the
// SignalEvents that cleared their threshold, and dedupes per
// (signal, subject, window) key (E6-03): the same key is emitted once.
// Results are queryable by window (`queryWindow`). No signal is ever padded.

import type { SignalRegistry } from "./registry";
import type { SignalEvent, SignalInput } from "./signal";

/** One scan over a window of inputs. */
export interface ScanResult {
  /** The window identifier the scan was run for. */
  readonly window: string;
  /** Events emitted by this scan (deduped by event id). */
  readonly events: ReadonlyArray<SignalEvent>;
  /** Keys that were already present when this scan ran (dedupe hits). */
  readonly deduped: ReadonlyArray<string>;
  /** How many inputs were evaluated. */
  readonly evaluated: number;
}

/** The scan service: run once and query the stored window index. */
export interface ScannerInterface {
  /**
   * Evaluates every registered signal over `inputs`. Returns the events that
   * cleared a threshold, deduped by (signal, subject, window).
   */
  readonly run: (inputs: ReadonlyArray<SignalInput>) => ScanResult;
  /** Events stored for one window, in insertion order. */
  readonly queryWindow: (window: string) => ReadonlyArray<SignalEvent>;
  /** Every stored event, in insertion order. */
  readonly all: () => ReadonlyArray<SignalEvent>;
}

/** Builds the scanner over a registry; storage is in memory for this module. */
export function createScanner(registry: SignalRegistry): ScannerInterface {
  const seen = new Set<string>();
  const byWindow = new Map<string, SignalEvent[]>();
  const ordered: SignalEvent[] = [];

  const run = (inputs: ReadonlyArray<SignalInput>): ScanResult => {
    const events: SignalEvent[] = [];
    const deduped: string[] = [];
    const definitions = registry.list();
    for (const input of inputs) {
      for (const definition of definitions) {
        const event = definition.evaluate(input);
        if (event === null) continue;
        if (seen.has(event.id)) {
          deduped.push(event.id);
          continue;
        }
        seen.add(event.id);
        events.push(event);
        ordered.push(event);
        let list = byWindow.get(event.window);
        if (!list) {
          list = [];
          byWindow.set(event.window, list);
        }
        list.push(event);
      }
    }
    return {
      window: inputs.length > 0 ? inputs[0]!.window : "",
      events,
      deduped,
      evaluated: inputs.length,
    };
  };

  return {
    run,
    queryWindow: (window) => byWindow.get(window) ?? [],
    all: () => ordered,
  };
}
