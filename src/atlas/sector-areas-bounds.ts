/* Объекты границ сектора в документе областей.
 *
 * Контур сектора Копрулу, гало и туманности живут в `data/sector-areas.json` как
 * области с полем `boundary` (решение `sector-bounds-in-areas`). Отрисовка,
 * облака туманностей, обрезка гало, области действия и экран «Линии» работают
 * с прежней моделью `SectorBounds`; этот модуль строит её из документа областей
 * и записывает её правки обратно. Чистые функции: без DOM и состояния.
 */

import { parseBounds } from './sector-bounds.ts';
import type { BoundsPrimitive, SectorBounds } from './sector-bounds.ts';
import type { Area, AreaPoint, SectorAreasDoc } from './sector-areas-contract.ts';

/** Метка источника в собранном `SectorBounds`: откуда взяты контуры. */
export const BOUNDS_FROM_AREAS_SOURCE = 'data/sector-areas.json';

/** Область — объект границ сектора (сектор, гало или туманность). */
export function isBoundaryArea(area: Area): boolean {
  return area.boundary !== undefined;
}

/** Вспомогательные вершины, ещё указывающие внутрь кольца (после правки формы — отбрасываются). */
function validSoft(soft: readonly number[] | undefined, length: number): readonly number[] {
  if (soft === undefined) return [];
  const inside = soft.filter((index) => Number.isInteger(index) && index > 0 && index < length - 1);
  return [...new Set(inside)].sort((a, b) => a - b);
}

function primitiveOf(area: Area): BoundsPrimitive | null {
  const boundary = area.boundary;
  const ring = area.rings[0];
  if (boundary === undefined || ring === undefined) return null;
  const points = ring.map((point): [number, number] => [point[0], point[1]]);
  const soft = validSoft(boundary.soft, points.length);
  return {
    id: area.id,
    kind: boundary.kind,
    style: { strokeWidth: boundary.style.strokeWidth, dash: [...boundary.style.dash], color: boundary.style.color },
    label: area.name,
    points,
    ...(soft.length > 0 ? { soft } : {}),
    ...(boundary.blink !== undefined ? { blink: boundary.blink } : {}),
  };
}

/**
 * Границы сектора из документа областей, в порядке областей. Результат прошёл
 * разбор `parseBounds`, поэтому потребители получают те же гарантии, что и от
 * прежнего файла. Некорректный объект границ — `RangeError` с причиной.
 */
export function boundsFromAreas(doc: SectorAreasDoc): SectorBounds {
  const bounds = doc.areas
    .map(primitiveOf)
    .filter((item): item is BoundsPrimitive => item !== null);
  return parseBounds({ version: 1, mapSize: 10000, source: BOUNDS_FROM_AREAS_SOURCE, bounds });
}

/** То же, но без исключения: `null`, если документа нет или объект границ некорректен. */
export function boundsFromAreasOrNull(doc: SectorAreasDoc | null | undefined): SectorBounds | null {
  if (doc === null || doc === undefined) return null;
  try {
    return boundsFromAreas(doc);
  } catch {
    return null;
  }
}

function areaOfPrimitive(primitive: BoundsPrimitive, previous: Area | undefined): Area {
  const ring: AreaPoint[] = primitive.points.map((point): AreaPoint => [point[0], point[1]]);
  const geometryChanged = previous === undefined
    || previous.rings.length !== 1
    || JSON.stringify(previous.rings[0]) !== JSON.stringify(ring);
  const boundary = {
    kind: primitive.kind,
    style: { strokeWidth: primitive.style.strokeWidth, dash: [...primitive.style.dash], color: primitive.style.color },
    ...(primitive.soft !== undefined && primitive.soft.length > 0 ? { soft: [...primitive.soft] } : {}),
    ...(primitive.blink !== undefined ? { blink: primitive.blink } : {}),
  };
  if (previous !== undefined) {
    return {
      ...previous,
      name: primitive.label,
      closed: primitive.kind !== 'halo',
      rings: [ring],
      boundary,
      // Якоря описывают прежнюю форму: после правки «Линиями» они устаревают.
      ...(geometryChanged ? { contourAnchors: [] } : {}),
    };
  }
  return {
    id: primitive.id,
    name: primitive.label,
    parentId: null,
    address: null,
    source: 'import',
    closed: primitive.kind !== 'halo',
    rings: [ring],
    strokes: [],
    states: [],
    scopeId: null,
    location: null,
    detail: null,
    distance: null,
    band: null,
    events: [],
    contourAnchors: [],
    boundary,
  };
}

/**
 * Документ областей с границами из `bounds`: объекты границ обновляются по
 * идентификатору, новые добавляются в конец, исчезнувшие удаляются (вместе со
 * ссылками групп и сочетаний на них). Обычные области не трогаются. Если
 * ничего не изменилось, возвращается тот же документ.
 */
export function withBoundsInAreas(doc: SectorAreasDoc, bounds: SectorBounds): SectorAreasDoc {
  const byId = new Map(bounds.bounds.map((item) => [item.id, item]));
  const existing = new Map(doc.areas.filter(isBoundaryArea).map((area) => [area.id, area]));
  const removed = new Set([...existing.keys()].filter((id) => !byId.has(id)));
  const areas: Area[] = [];
  let changed = removed.size > 0;
  for (const area of doc.areas) {
    if (removed.has(area.id)) continue;
    const primitive = isBoundaryArea(area) ? byId.get(area.id) : undefined;
    if (primitive === undefined) {
      areas.push(area);
      continue;
    }
    const next = areaOfPrimitive(primitive, area);
    if (JSON.stringify(next) !== JSON.stringify(area)) changed = true;
    areas.push(next);
  }
  for (const primitive of bounds.bounds) {
    if (existing.has(primitive.id)) continue;
    if (doc.areas.some((area) => area.id === primitive.id)) {
      throw new RangeError(`Объект границ ${primitive.id}: идентификатор уже занят обычной областью.`);
    }
    areas.push(areaOfPrimitive(primitive, undefined));
    changed = true;
  }
  if (!changed) return doc;
  if (removed.size === 0) return { ...doc, areas };
  return {
    ...doc,
    areas: areas.map((area) => (area.parentId !== null && removed.has(area.parentId) ? { ...area, parentId: null } : area)),
    groups: (doc.groups ?? []).map((group) => ({ ...group, areaIds: group.areaIds.filter((id) => !removed.has(id)) })),
    pairs: (doc.pairs ?? []).filter((pair) => !removed.has(pair.areaA) && !removed.has(pair.areaB)),
  };
}

/** Идентификаторы объектов границ, которые отличаются между документами (для журнала). */
export function changedBoundaryIds(before: SectorAreasDoc, after: SectorAreasDoc): string[] {
  const was = new Map(before.areas.filter(isBoundaryArea).map((area) => [area.id, JSON.stringify(area)]));
  const now = new Map(after.areas.filter(isBoundaryArea).map((area) => [area.id, JSON.stringify(area)]));
  const ids = new Set<string>();
  for (const [id, text] of now) if (was.get(id) !== text) ids.add(id);
  for (const id of was.keys()) if (!now.has(id)) ids.add(id);
  return [...ids];
}

/** Короткое описание объекта границ для панели свойств. */
export function boundaryLabel(area: Area): string | null {
  const boundary = area.boundary;
  if (boundary === undefined) return null;
  const kind = boundary.kind === 'sector' ? 'контур сектора' : boundary.kind === 'halo' ? 'гало (открытая линия)' : 'туманность';
  const dash = boundary.style.dash.length > 0 ? ', пунктир ' + boundary.style.dash.join('/') : '';
  return kind + ' · линия ' + String(boundary.style.strokeWidth) + dash;
}
