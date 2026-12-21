export type SimInput =
  | { type: 'button'; button: 'home' }
  | { type: 'touch'; action: 'tap'; x: number; y: number }
  | { type: 'touch'; action: 'down'; x: number; y: number }
  | { type: 'touch'; action: 'move'; x: number; y: number }
  | { type: 'touch'; action: 'up'; x: number; y: number }
  | {
      type: 'touch';
      action: 'swipe';
      x: number;
      y: number;
      x2: number;
      y2: number;
      durationMs: number;
    }
  | { type: 'text'; text: string };

/** Validates untrusted input at the backend boundary. Coordinates are normalized 0..1. */
export function parseSimInput(raw: unknown): SimInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const unit = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
  if (r.type === 'touch') {
    if (r.action === 'tap' && unit(r.x) && unit(r.y)) {
      return { type: 'touch', action: 'tap', x: r.x, y: r.y };
    }
    if ((r.action === 'down' || r.action === 'move' || r.action === 'up') && unit(r.x) && unit(r.y)) {
      return r.action === 'down'
        ? { type: 'touch', action: 'down', x: r.x, y: r.y }
        : r.action === 'move'
          ? { type: 'touch', action: 'move', x: r.x, y: r.y }
          : { type: 'touch', action: 'up', x: r.x, y: r.y };
    }
    if (r.action === 'swipe' && unit(r.x) && unit(r.y) && unit(r.x2) && unit(r.y2)) {
      const durationMs =
        typeof r.durationMs === 'number' && Number.isFinite(r.durationMs)
          ? Math.min(3000, Math.max(50, Math.round(r.durationMs)))
          : 300;
      return { type: 'touch', action: 'swipe', x: r.x, y: r.y, x2: r.x2, y2: r.y2, durationMs };
    }
    return null;
  }
  if (r.type === 'button' && r.button === 'home') return { type: 'button', button: 'home' };
  if (r.type === 'text' && typeof r.text === 'string') {
    const text = r.text.replace(/[\r\n\t]+/g, ' ').slice(0, 200).trim();
    return text ? { type: 'text', text } : null;
  }
  return null;
}
