/**
 * Formulation registry.
 *
 * Only formulations with a verified W8 contract may be used. Adding an entry
 * here is a semantic claim: the controller will serialize to exactly this W8
 * `qdef` and interpret only the documented `choice` index.
 *
 * Verified in G0 (docs/verdict2/controller/W8_CONTRACT.md):
 *   legacy.choice — qdef.type "choice", criteria object, choice = zero-based
 *   index into criteria key order. No confidence, no abstain head.
 */

export const LEGACY_CHOICE = "legacy.choice";

const REGISTRY = new Map([
  [
    LEGACY_CHOICE,
    Object.freeze({
      id: LEGACY_CHOICE,
      qdefType: "choice",
      minOptions: 2,
      maxOptions: 8,
      // The controller must never claim a calibrated probability.
      exposesConfidence: false,
      supportsAbstainHead: false,
    }),
  ],
]);

export function getFormulation(id) {
  return REGISTRY.get(id) ?? null;
}

export function isSupportedFormulation(id) {
  return REGISTRY.has(id);
}

export function listFormulations() {
  return [...REGISTRY.values()];
}
