import type { TelemetryEvent, TelemetryKind, TelemetryView } from '../types.ts';

/**
 * Шина телеметрии: по кольцевому буферу на каждый вид событий.
 * Память ограничена `capacity` событиями на вид, поэтому высокочастотные
 * сенсоры (курсор) не вытесняют редкие события (навигацию).
 */
export class TelemetryBus implements TelemetryView {
  private readonly buffers = new Map<TelemetryKind, TelemetryEvent[]>();
  private readonly capacity: number;

  constructor(capacity = 64) {
    this.capacity = capacity;
  }

  push(event: TelemetryEvent): void {
    let buf = this.buffers.get(event.kind);
    if (!buf) this.buffers.set(event.kind, (buf = []));
    buf.push(event);
    if (buf.length > this.capacity) buf.shift();
  }

  last<K extends TelemetryKind>(kind: K): TelemetryEvent<K> | undefined {
    const buf = this.buffers.get(kind);
    return buf?.[buf.length - 1] as TelemetryEvent<K> | undefined;
  }

  since<K extends TelemetryKind>(kind: K, fromTs: number): TelemetryEvent<K>[] {
    const buf = this.buffers.get(kind);
    if (!buf) return [];
    let i = buf.length;
    while (i > 0 && buf[i - 1].ts >= fromTs) i--;
    return buf.slice(i) as TelemetryEvent<K>[];
  }

  clear(kind?: TelemetryKind): void {
    if (kind) this.buffers.delete(kind);
    else this.buffers.clear();
  }
}
