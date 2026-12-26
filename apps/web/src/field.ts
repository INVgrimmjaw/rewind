import type { EventType } from "@rewind/api/types";

// Where each message's mark goes. The drawing is in MessageField.tsx.

export interface Grid {
  columns: number;
  rows: number;
  /** Width and height of a cell in CSS pixels. */
  cell: number;
}

const LARGEST = 28;
const SMALLEST = 5;

/** The largest cells that fit, so that the whole recording is seen at once. */
export function layout(total: number, width: number, height: number): Grid {
  for (let cell = LARGEST; ; cell--) {
    const columns = Math.max(1, Math.floor(width / cell));
    const rows = Math.ceil(total / columns);
    if (rows * cell <= height || cell === SMALLEST) return { columns, rows, cell };
  }
}

/** The index of the message under a point, if there is one. */
export function indexAt(
  { columns, cell }: Grid,
  total: number,
  x: number,
  y: number,
): number | undefined {
  const [column, row] = [Math.floor(x / cell), Math.floor(y / cell)];
  if (column < 0 || column >= columns || row < 0) return undefined;
  const index = row * columns + column;
  return index < total ? index : undefined;
}

/** Always the same colour for a type, whatever else is in the recording. */
export const typeColor: Record<EventType, string> = {
  "inventory.restocked": "#6c5ce7",
  "order.placed": "#4aa3f0",
  "payment.completed": "#159a5a",
  "order.requested": "#8d959e",
  "stock.added": "#c9a227",
  "stock.reserved": "#d55bb0",
  "stock.rejected": "#b0486a",
  "stock.committed": "#4fb8b0",
};
