// Successor lookup for the phone overflow-label bound (FR1, FR2).
//
// For each block, the nearest later start column in the same lane -- the
// following bar or diamond its overflow pill must stop before. Milestones
// count as successors: their diamond is a real collision target too. The
// lookup is keyed by block id, so the render reads it in O(1) per block.
//
// Complexity: blocks are grouped by lane and sorted by resolved start column
// (O(n log n)), then a single backward pass per lane assigns each block the
// next strictly greater column. Blocks sharing a start column are processed
// as a group, so equal starts never count as successors of each other --
// exactly the FR1 `otherColumn > startColumn` semantics. The compressed
// display mapping is respected because callers pass the board's
// `resolveColumn` (real week index -> displayed column).
export function buildNextStartColumnLookup(blocks, resolveColumn) {
  const byLane = new Map();
  for (const block of blocks) {
    const lane = byLane.get(block.laneId);
    if (lane) lane.push(block);
    else byLane.set(block.laneId, [block]);
  }
  const lookup = new Map();
  for (const laneBlocks of byLane.values()) {
    const sorted = [...laneBlocks].sort((a, b) => resolveColumn(a.startIdx) - resolveColumn(b.startIdx));
    // Backward pass: nextGreater is the smallest start column strictly
    // greater than the group currently being assigned. Equal-column blocks
    // are assigned together before nextGreater drops to their column, so a
    // block never names a same-column block as its successor.
    let nextGreater = null;
    let i = sorted.length - 1;
    while (i >= 0) {
      const column = resolveColumn(sorted[i].startIdx);
      let j = i;
      while (j >= 0 && resolveColumn(sorted[j].startIdx) === column) {
        lookup.set(sorted[j].id, nextGreater);
        j -= 1;
      }
      if (nextGreater === null || column < nextGreater) nextGreater = column;
      i = j;
    }
  }
  return lookup;
}
