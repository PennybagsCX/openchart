// Purpose: Own the signal plugin interface (E6-07): new signals are additive.
//
// A plugin registers a SignalDefinition with the registry; this module knows
// nothing about the definition's internals, only its declared contract. New
// signals register with no core change. Chain-neutral by construction: a
// SignalInput carries an optional `chain` string only for reporting.

import { SIGNAL_DEFINITIONS } from "./definitions";
import type { SignalDefinition } from "./signal";

/** The registry's contract: one map of definitions keyed by name. */
export interface SignalRegistry {
  /** Adds one definition; duplicate names reject. */
  readonly register: (definition: SignalDefinition) => void;
  /** Lists every registered definition (insertion order). */
  readonly list: () => ReadonlyArray<SignalDefinition>;
  /** Finds one by name, or undefined. */
  readonly get: (name: string) => SignalDefinition | undefined;
  /** Number of registered definitions. */
  readonly size: () => number;
}

/** Builds a registry seeded with the v1 definitions. */
export function createSignalRegistry(
  initial: ReadonlyArray<SignalDefinition> = SIGNAL_DEFINITIONS,
): SignalRegistry {
  const definitions = new Map<string, SignalDefinition>();
  for (const definition of initial)
    definitions.set(definition.name, definition);
  return {
    register: (definition) => {
      if (definitions.has(definition.name)) {
        throw new Error(`Signal already registered: ${definition.name}`);
      }
      definitions.set(definition.name, definition);
    },
    list: () => Array.from(definitions.values()),
    get: (name) => definitions.get(name),
    size: () => definitions.size,
  };
}
