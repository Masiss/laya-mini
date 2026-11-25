/**
 * Bounded in-memory queue for the shadow lane.
 *
 * Contract (invariant "không khóa phiên" + "bounded memory"):
 *   - push() never throws and never awaits; it drops when full and counts the drop.
 *   - the queue never grows past `max`.
 *   - drain() returns and clears everything, used on shutdown/reload.
 */
export function createBoundedQueue(max) {
  if (!Number.isInteger(max) || max < 1) throw new Error("max must be a positive integer");
  let items = [];
  let dropped = 0;
  let droppedByReason = Object.create(null);

  return {
    push(item, reason = "full") {
      if (items.length >= max) {
        dropped += 1;
        droppedByReason[reason] = (droppedByReason[reason] ?? 0) + 1;
        return false;
      }
      items.push(item);
      return true;
    },
    shift() {
      return items.shift();
    },
    get length() {
      return items.length;
    },
    get dropped() {
      return dropped;
    },
    get droppedByReason() {
      return { ...droppedByReason };
    },
    drain() {
      const out = items;
      items = [];
      return out;
    },
  };
}
