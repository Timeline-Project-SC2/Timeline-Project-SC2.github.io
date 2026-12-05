/**
 * Объединение замкнутых контуров (полигонов) без внутренних границ.
 *
 * Нужен режиму рисования «Формировать границы по новым изменениям»: когда
 * новый замкнутый штрих накладывается на уже нарисованные штрихи той же
 * области, они сливаются в один внешний контур — без линий внутри.
 *
 * Метод — «планарное разбиение»: все рёбра режутся во всех точках пересечения
 * и касания (включая совпадающие участки, обычные при привязке к сетке),
 * одинаковые куски схлопываются, а остаются только те, у которых с одной
 * стороны внутренность объединения, а с другой — пустота. Оставшиеся куски
 * ориентируются внутренностью влево и сшиваются в кольца. Такой подход не
 * ломается на общих рёбрах и вершинах, где классические методы (Greiner —
 * Hormann) требуют особых случаев.
 *
 * Результат: внешние кольца (положительная площадь) и дырки (отрицательная).
 * Кольца отдаются без замыкающей копии первой точки, лишние вершины на прямых
 * участках убраны. Модуль чистый: без DOM и без состояния.
 */

import type { AreaPoint, Ring } from './sector-areas-contract.ts';

/** Совпадение вершин в мировых единицах карты (поле 0…10000). */
const VERTEX_EPS = 1e-6;
/** Сдвиг пробной точки от ребра при проверке «внутри/снаружи». */
const SIDE_OFFSET = 1e-3;

export interface UnionResult {
  /** Внешние контуры объединения. */
  readonly outers: readonly Ring[];
  /** Дырки — пустоты, со всех сторон окружённые объединением. */
  readonly holes: readonly Ring[];
}

/** Знаковая площадь кольца без замыкающей копии (положительна при обходе против часовой стрелки в осях x→, y↑). */
export function signedArea(ring: Ring): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

/** Точка внутри кольца по правилу чёт-нечет. */
function inside(ring: Ring, x: number, y: number): boolean {
  let result = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i]!;
    const b = ring[j]!;
    if ((a[1] > y) !== (b[1] > y) && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) {
      result = !result;
    }
  }
  return result;
}

/** Убирает замыкающую копию и повторы подряд; кольцо без площади отбрасывается. */
export function cleanRing(points: readonly AreaPoint[]): Ring | null {
  const out: AreaPoint[] = [];
  for (const point of points) {
    const last = out[out.length - 1];
    if (last !== undefined && Math.abs(last[0] - point[0]) <= VERTEX_EPS && Math.abs(last[1] - point[1]) <= VERTEX_EPS) continue;
    out.push([point[0], point[1]]);
  }
  while (out.length > 1) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.abs(first[0] - last[0]) > VERTEX_EPS || Math.abs(first[1] - last[1]) > VERTEX_EPS) break;
    out.pop();
  }
  if (out.length < 3 || Math.abs(signedArea(out)) <= VERTEX_EPS) return null;
  return out;
}

/** Пул вершин: близкие точки (в пределах `VERTEX_EPS`) получают один номер. */
class VertexPool {
  readonly points: AreaPoint[] = [];
  private readonly buckets = new Map<string, number[]>();

  private key(ix: number, iy: number): string {
    return ix + ':' + iy;
  }

  id(x: number, y: number): number {
    const ix = Math.floor(x / (VERTEX_EPS * 4));
    const iy = Math.floor(y / (VERTEX_EPS * 4));
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (const index of this.buckets.get(this.key(ix + dx, iy + dy)) ?? []) {
          const point = this.points[index]!;
          if (Math.abs(point[0] - x) <= VERTEX_EPS && Math.abs(point[1] - y) <= VERTEX_EPS) return index;
        }
      }
    }
    const index = this.points.length;
    this.points.push([x, y]);
    const bucket = this.key(ix, iy);
    const list = this.buckets.get(bucket);
    if (list === undefined) this.buckets.set(bucket, [index]);
    else list.push(index);
    return index;
  }
}

interface Edge {
  readonly a: AreaPoint;
  readonly b: AreaPoint;
  /** Параметры точек разреза вдоль ребра, `0…1`. */
  readonly cuts: number[];
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

function makeEdge(a: AreaPoint, b: AreaPoint): Edge {
  return {
    a,
    b,
    cuts: [0, 1],
    minX: Math.min(a[0], b[0]),
    maxX: Math.max(a[0], b[0]),
    minY: Math.min(a[1], b[1]),
    maxY: Math.max(a[1], b[1]),
  };
}

/** Параметр проекции точки `p` на ребро `e`. */
function project(e: Edge, p: AreaPoint): number {
  const dx = e.b[0] - e.a[0];
  const dy = e.b[1] - e.a[1];
  const len2 = dx * dx + dy * dy;
  return len2 === 0 ? 0 : ((p[0] - e.a[0]) * dx + (p[1] - e.a[1]) * dy) / len2;
}

/** Расстояние от точки до прямой ребра. */
function lineDistance(e: Edge, p: AreaPoint): number {
  const dx = e.b[0] - e.a[0];
  const dy = e.b[1] - e.a[1];
  const len = Math.hypot(dx, dy);
  return len === 0 ? Math.hypot(p[0] - e.a[0], p[1] - e.a[1]) : Math.abs((p[0] - e.a[0]) * dy - (p[1] - e.a[1]) * dx) / len;
}

function addCut(e: Edge, t: number): void {
  if (t > 0 && t < 1) e.cuts.push(t);
}

/** Режет оба ребра в точках пересечения, касания и вдоль общего участка. */
function intersect(e: Edge, f: Edge): void {
  if (e.maxX < f.minX - VERTEX_EPS || f.maxX < e.minX - VERTEX_EPS) return;
  if (e.maxY < f.minY - VERTEX_EPS || f.maxY < e.minY - VERTEX_EPS) return;
  const rx = e.b[0] - e.a[0];
  const ry = e.b[1] - e.a[1];
  const sx = f.b[0] - f.a[0];
  const sy = f.b[1] - f.a[1];
  const denom = rx * sy - ry * sx;
  const lenE = Math.hypot(rx, ry);
  const lenF = Math.hypot(sx, sy);
  const parallel = Math.abs(denom) <= 1e-12 * lenE * lenF;
  if (parallel) {
    // Общий участок на одной прямой: концы каждого ребра режут другое.
    if (lineDistance(e, f.a) > VERTEX_EPS || lineDistance(e, f.b) > VERTEX_EPS) return;
    addCut(e, project(e, f.a));
    addCut(e, project(e, f.b));
    addCut(f, project(f, e.a));
    addCut(f, project(f, e.b));
    return;
  }
  const qx = f.a[0] - e.a[0];
  const qy = f.a[1] - e.a[1];
  const t = (qx * sy - qy * sx) / denom;
  const u = (qx * ry - qy * rx) / denom;
  const tolE = VERTEX_EPS / lenE;
  const tolF = VERTEX_EPS / lenF;
  if (t < -tolE || t > 1 + tolE || u < -tolF || u > 1 + tolF) return;
  addCut(e, t);
  addCut(f, u);
}

/**
 * Объединяет замкнутые кольца. Кольца могут пересекаться, касаться, делить
 * рёбра и вкладываться друг в друга; вырожденные (без площади) пропускаются.
 */
export function unionRings(rings: readonly (readonly AreaPoint[])[]): UnionResult {
  const clean = rings.map(cleanRing).filter((ring): ring is Ring => ring !== null);
  if (clean.length === 0) return { outers: [], holes: [] };

  const edges: Edge[] = [];
  for (const ring of clean) {
    for (let i = 0; i < ring.length; i += 1) edges.push(makeEdge(ring[i]!, ring[(i + 1) % ring.length]!));
  }
  for (let i = 0; i < edges.length; i += 1) {
    for (let j = i + 1; j < edges.length; j += 1) intersect(edges[i]!, edges[j]!);
  }

  // Куски рёбер между соседними разрезами; одинаковые куски — один отрезок.
  const pool = new VertexPool();
  const segments = new Map<string, [number, number]>();
  for (const edge of edges) {
    const cuts = [...edge.cuts].sort((x, y) => x - y);
    let previous = -1;
    for (const t of cuts) {
      const id = pool.id(edge.a[0] + (edge.b[0] - edge.a[0]) * t, edge.a[1] + (edge.b[1] - edge.a[1]) * t);
      if (previous !== -1 && previous !== id) {
        const key = previous < id ? previous + ':' + id : id + ':' + previous;
        if (!segments.has(key)) segments.set(key, [previous, id]);
      }
      previous = id;
    }
  }

  const coveredBy = (x: number, y: number): boolean => clean.some((ring) => inside(ring, x, y));

  // Граница объединения: с одной стороны внутренность, с другой — пустота.
  // Направляем отрезок так, чтобы внутренность была слева.
  const outgoing = new Map<number, number[]>();
  const directed: [number, number][] = [];
  for (const [u, v] of segments.values()) {
    const p = pool.points[u]!;
    const q = pool.points[v]!;
    const dx = q[0] - p[0];
    const dy = q[1] - p[1];
    const len = Math.hypot(dx, dy);
    if (len === 0) continue;
    const offset = Math.min(SIDE_OFFSET, len / 4);
    const nx = (-dy / len) * offset;
    const ny = (dx / len) * offset;
    const mx = (p[0] + q[0]) / 2;
    const my = (p[1] + q[1]) / 2;
    const left = coveredBy(mx + nx, my + ny);
    const right = coveredBy(mx - nx, my - ny);
    if (left === right) continue;
    const edge: [number, number] = left ? [u, v] : [v, u];
    const index = directed.length;
    directed.push(edge);
    const list = outgoing.get(edge[0]);
    if (list === undefined) outgoing.set(edge[0], [index]);
    else list.push(index);
  }

  // Сшивка: на развилке берём самый левый поворот — так касающиеся в точке
  // фигуры остаются отдельными простыми кольцами.
  const used = new Array<boolean>(directed.length).fill(false);
  const outers: Ring[] = [];
  const holes: Ring[] = [];
  for (let start = 0; start < directed.length; start += 1) {
    if (used[start]) continue;
    const loop: number[] = [];
    let current = start;
    let guard = directed.length + 1;
    while (!used[current] && guard > 0) {
      guard -= 1;
      used[current] = true;
      const [from, to] = directed[current]!;
      loop.push(from);
      const candidates = (outgoing.get(to) ?? []).filter((index) => !used[index] || index === start);
      if (candidates.length === 0) break;
      const a = pool.points[from]!;
      const b = pool.points[to]!;
      const back = Math.atan2(a[1] - b[1], a[0] - b[0]);
      let best = candidates[0]!;
      let bestTurn = -Infinity;
      for (const index of candidates) {
        const c = pool.points[directed[index]![1]]!;
        let turn = Math.atan2(c[1] - b[1], c[0] - b[0]) - back;
        // Угол против часовой стрелки от обратного направления, (0, 2π].
        while (turn <= 0) turn += Math.PI * 2;
        while (turn > Math.PI * 2) turn -= Math.PI * 2;
        // Самый левый поворот — наименьший угол от обратного направления
        // по часовой стрелке, то есть наибольший против неё.
        if (turn > bestTurn) {
          bestTurn = turn;
          best = index;
        }
      }
      if (best === start) break;
      current = best;
    }
    const ring = dropCollinear(loop.map((id) => pool.points[id]!));
    if (ring === null) continue;
    if (signedArea(ring) > 0) outers.push(ring);
    else holes.push(ring);
  }
  return { outers, holes };
}

/** Убирает вершины на прямых участках (остатки разрезов и повторы). */
function dropCollinear(points: readonly AreaPoint[]): Ring | null {
  let ring = [...points];
  let changed = true;
  while (changed && ring.length >= 3) {
    changed = false;
    const next: AreaPoint[] = [];
    for (let i = 0; i < ring.length; i += 1) {
      const prev = next.length > 0 ? next[next.length - 1]! : ring[(i - 1 + ring.length) % ring.length]!;
      const point = ring[i]!;
      const after = ring[(i + 1) % ring.length]!;
      const ux = point[0] - prev[0];
      const uy = point[1] - prev[1];
      const vx = after[0] - point[0];
      const vy = after[1] - point[1];
      const cross = ux * vy - uy * vx;
      const scale = Math.hypot(ux, uy) * Math.hypot(vx, vy);
      const straight = scale === 0 || (Math.abs(cross) <= 1e-9 * scale && ux * vx + uy * vy > 0);
      if (straight) {
        changed = true;
        continue;
      }
      next.push(point);
    }
    ring = next;
  }
  return cleanRing(ring);
}

/**
 * Касаются ли или перекрываются ли два кольца (общая точка границы или одно
 * внутри другого). Нужен, чтобы сливать только связанные фигуры.
 */
export function ringsTouch(first: readonly AreaPoint[], second: readonly AreaPoint[]): boolean {
  const a = cleanRing(first);
  const b = cleanRing(second);
  if (a === null || b === null) return false;
  if (!bboxesTouch(a, b)) return false;
  for (let i = 0; i < a.length; i += 1) {
    const e = makeEdge(a[i]!, a[(i + 1) % a.length]!);
    for (let j = 0; j < b.length; j += 1) {
      const f = makeEdge(b[j]!, b[(j + 1) % b.length]!);
      if (segmentsTouch(e, f)) return true;
    }
  }
  return inside(b, a[0]![0], a[0]![1]) || inside(a, b[0]![0], b[0]![1]);
}

function bboxesTouch(a: Ring, b: Ring): boolean {
  const box = (ring: Ring): [number, number, number, number] => {
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (const [x, y] of ring) {
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
    }
    return [minX, minY, maxX, maxY];
  };
  const [ax0, ay0, ax1, ay1] = box(a);
  const [bx0, by0, bx1, by1] = box(b);
  return ax0 <= bx1 + VERTEX_EPS && bx0 <= ax1 + VERTEX_EPS && ay0 <= by1 + VERTEX_EPS && by0 <= ay1 + VERTEX_EPS;
}

function segmentsTouch(e: Edge, f: Edge): boolean {
  if (e.maxX < f.minX - VERTEX_EPS || f.maxX < e.minX - VERTEX_EPS) return false;
  if (e.maxY < f.minY - VERTEX_EPS || f.maxY < e.minY - VERTEX_EPS) return false;
  const rx = e.b[0] - e.a[0];
  const ry = e.b[1] - e.a[1];
  const sx = f.b[0] - f.a[0];
  const sy = f.b[1] - f.a[1];
  const denom = rx * sy - ry * sx;
  const lenE = Math.hypot(rx, ry);
  const lenF = Math.hypot(sx, sy);
  if (Math.abs(denom) <= 1e-12 * lenE * lenF) {
    if (lineDistance(e, f.a) > VERTEX_EPS) return false;
    const t0 = project(e, f.a);
    const t1 = project(e, f.b);
    const tol = VERTEX_EPS / lenE;
    return Math.max(t0, t1) >= -tol && Math.min(t0, t1) <= 1 + tol;
  }
  const qx = f.a[0] - e.a[0];
  const qy = f.a[1] - e.a[1];
  const t = (qx * sy - qy * sx) / denom;
  const u = (qx * ry - qy * rx) / denom;
  const tolE = VERTEX_EPS / lenE;
  const tolF = VERTEX_EPS / lenF;
  return t >= -tolE && t <= 1 + tolE && u >= -tolF && u <= 1 + tolF;
}
