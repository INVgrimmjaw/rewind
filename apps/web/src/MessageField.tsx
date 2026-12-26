import type { RecordingDetails } from "@rewind/api/types";
import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { indexAt, layout, typeColor, type Grid } from "./field.js";
import { count, typeName } from "./text.js";

const FADE_MS = 700;
const CULPRIT = "#ff5a1f";
const INK = "#f4f5f6";
const FAINT = "#5b626a";

interface Props {
  recording: Pick<RecordingDetails, "types" | "messages">;
  /** The seqs of messages to show in full. The others fade. */
  lit?: ReadonlySet<number> | null;
  /** The seqs of the messages that were found. */
  culprits?: ReadonlySet<number>;
  /** Told by screen readers, which cannot read the picture. */
  label: string;
  onPick?: (seq: number) => void;
}

/** One mark per message, in order, from left to right and top to bottom. */
export function MessageField({ recording, lit = null, culprits, label, onPick }: Props) {
  const { types, messages } = recording;
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);
  const [hovered, setHovered] = useState<number>();
  /** How visible each mark is right now, from 0 to 1. */
  const strength = useRef<Float32Array>(new Float32Array(0));

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);

  const grid = useMemo<Grid | undefined>(
    () => (width > 0 ? layout(messages.length, width, width < 600 ? 520 : 440) : undefined),
    [messages.length, width],
  );

  useEffect(() => {
    if (!grid) return;
    const context = canvas.current!.getContext("2d")!;
    const scale = window.devicePixelRatio || 1;
    canvas.current!.width = width * scale;
    canvas.current!.height = grid.rows * grid.cell * scale;
    context.setTransform(scale, 0, 0, scale, 0, 0);

    const target = messages.map(([seq]) => (culprits ?? lit)?.has(seq) ?? true ? 1 : 0);
    // The first picture is shown at once. Only changes are animated.
    if (strength.current.length !== messages.length) strength.current = Float32Array.from(target);
    const from = strength.current.slice();
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const start = performance.now();
    let frame = 0;

    const draw = (now: number) => {
      const progress = still ? 1 : Math.min(1, Math.max(0, (now - start) / FADE_MS));
      const eased = 1 - (1 - progress) ** 3;
      context.clearRect(0, 0, width, grid.rows * grid.cell);
      messages.forEach(([seq, type, duplicate], index) => {
        const shown = from[index]! + (target[index]! - from[index]!) * eased;
        strength.current[index] = shown;
        const x = (index % grid.columns) * grid.cell + grid.cell / 2;
        const y = Math.floor(index / grid.columns) * grid.cell + grid.cell / 2;
        const found = culprits?.has(seq);
        // A message that was ruled out leaves a dot, so that its place stays.
        const dot = Math.max(1, grid.cell * 0.09);
        const full = grid.cell * (found ? 0.48 : 0.36);
        if (shown < 1) mark(context, x, y, dot, FAINT, 1);
        if (shown > 0) {
          const half = dot + (full - dot) * shown;
          mark(context, x, y, half, found ? CULPRIT : typeColor[types[type]!], shown);
          if (duplicate) {
            context.globalAlpha = shown;
            context.lineWidth = Math.max(1, grid.cell * 0.08);
            context.strokeStyle = INK;
            const outer = half + context.lineWidth / 2;
            context.strokeRect(x - outer, y - outer, outer * 2, outer * 2);
          }
        }
      });
      context.globalAlpha = 1;
      if (progress < 1) frame = requestAnimationFrame(draw);
    };
    draw(start);
    return () => cancelAnimationFrame(frame);
  }, [grid, width, types, messages, lit, culprits]);

  const pointed = (event: PointerEvent) => {
    const { left, top } = canvas.current!.getBoundingClientRect();
    return grid && indexAt(grid, messages.length, event.clientX - left, event.clientY - top);
  };
  const message = hovered === undefined ? undefined : messages[hovered];

  return (
    <div className="field" ref={box}>
      <canvas
        ref={canvas}
        role="img"
        aria-label={label}
        style={{ height: grid ? grid.rows * grid.cell : 120, cursor: onPick && message ? "pointer" : "default" }}
        onPointerMove={(event) => setHovered(pointed(event))}
        onPointerLeave={() => setHovered(undefined)}
        onClick={(event) => {
          const index = pointed(event as unknown as PointerEvent);
          if (index !== undefined) onPick?.(messages[index]![0]);
        }}
      />
      <p className="field-hint" aria-hidden="true">
        {message ? (
          <>
            Message {count(message[0])}: {typeName(types[message[1]]!)}
            {message[2] === 1 && ", delivered before"}
          </>
        ) : (
          "Each square is one message, in the order in which it arrived."
        )}
      </p>
    </div>
  );
}

function mark(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  half: number,
  color: string,
  alpha: number,
) {
  context.globalAlpha = alpha;
  context.fillStyle = color;
  context.fillRect(x - half, y - half, half * 2, half * 2);
}
