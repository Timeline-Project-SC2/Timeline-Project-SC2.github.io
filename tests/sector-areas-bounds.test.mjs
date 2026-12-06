/* Объекты границ сектора в документе областей (решение sector-bounds-in-areas):
 * сборка `SectorBounds` из областей, обратная запись правок «Линий»,
 * семантическая проверка контракта и выбор объекта границ только по линии. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  BOUNDS_FROM_AREAS_SOURCE,
  boundaryLabel,
  boundsFromAreas,
  boundsFromAreasOrNull,
  changedBoundaryIds,
  withBoundsInAreas,
} from '../src/atlas/sector-areas-bounds.ts';
import { createArea, parseSectorAreas, validateSectorAreas } from '../src/atlas/sector-areas-contract.ts';
import { pointHitsArea } from '../src/atlas/sector-areas-geometry.ts';

const doc = parseSectorAreas(await readFile(new URL('../data/sector-areas.json', import.meta.url), 'utf8'));
const SQUARE = [[1000, 1000], [2000, 1000], [2000, 2000], [1000, 2000], [1000, 1000]];

test('границы сектора собираются из объектов границ документа областей', () => {
  const bounds = boundsFromAreas(doc);
  assert.equal(bounds.source, BOUNDS_FROM_AREAS_SOURCE);
  assert.deepEqual(bounds.bounds.map((item) => [item.id, item.kind, item.label]), [
    ['sector.outline', 'sector', 'Сектор Копрулу'],
    ['halo.dashed', 'halo', 'Галактическое гало'],
    ['nebula.lost-signals', 'nebula', 'Zone of Lost Signals / Nebula class B'],
    ['nebula.fog-echos', 'nebula', 'Fog of Echos / Nebula class A'],
  ]);
  const halo = bounds.bounds.find((item) => item.kind === 'halo');
  assert.deepEqual(halo.style.dash, [12, 8]);
  assert.notDeepEqual(halo.points[0], halo.points.at(-1), 'гало остаётся открытой линией');
  assert.equal(boundsFromAreasOrNull(null), null);
});

test('обычные области в границы не попадают, а без изменений документ возвращается тем же', () => {
  const plain = createArea({ id: 'area-1', name: 'Обычная', rings: [SQUARE] });
  const mixed = { ...doc, areas: [...doc.areas, plain] };
  assert.equal(boundsFromAreas(mixed).bounds.length, 4);
  assert.equal(withBoundsInAreas(mixed, boundsFromAreas(mixed)), mixed);
});

test('правка «Линий» записывается в область: контур, имя, стиль; устаревшие якоря сбрасываются', () => {
  const anchored = {
    ...doc,
    areas: doc.areas.map((area) => (area.id === 'nebula.fog-echos'
      ? { ...area, contourAnchors: [{ ringIndex: 0, anchors: [{ s: 0, point: area.rings[0][0] }, { s: 0.5, point: area.rings[0][3] }] }] }
      : area)),
  };
  const bounds = boundsFromAreas(anchored);
  const edited = {
    ...bounds,
    bounds: bounds.bounds.map((item) => (item.id === 'nebula.fog-echos'
      ? { ...item, label: 'Туман эха', style: { ...item.style, strokeWidth: 4 }, points: item.points.map(([x, y]) => [x + 10, y]) }
      : item)),
  };
  const next = withBoundsInAreas(anchored, edited);
  const area = next.areas.find((item) => item.id === 'nebula.fog-echos');
  assert.equal(area.name, 'Туман эха');
  assert.equal(area.boundary.style.strokeWidth, 4);
  assert.equal(area.rings[0][0][0], bounds.bounds[3].points[0][0] + 10);
  assert.deepEqual(area.contourAnchors, []);
  assert.deepEqual(changedBoundaryIds(anchored, next), ['nebula.fog-echos']);
  assert.deepEqual(boundsFromAreas(next).bounds[3], edited.bounds[3], 'обратная сборка совпадает с правкой');
});

test('новый объект «Линий» становится областью, удалённый — исчезает вместе со ссылками', () => {
  const plain = createArea({ id: 'area-1', name: 'Обычная', rings: [SQUARE], parentId: 'nebula.lost-signals' });
  const base = {
    ...doc,
    areas: [...doc.areas, plain],
    groups: [{ id: 'group-1', name: 'Туманности', areaIds: ['nebula.lost-signals', 'nebula.fog-echos'] }],
  };
  const bounds = boundsFromAreas(base);
  const halo = { id: 'halo.custom-1', kind: 'halo', label: 'Гало 1', style: { strokeWidth: 2, dash: [12, 8], color: 'tactical' }, points: [[100, 100], [900, 400]] };
  const next = withBoundsInAreas(base, { ...bounds, bounds: [...bounds.bounds.filter((item) => item.id !== 'nebula.lost-signals'), halo] });
  const added = next.areas.find((area) => area.id === 'halo.custom-1');
  assert.equal(added.closed, false);
  assert.equal(added.source, 'import');
  assert.equal(added.boundary.kind, 'halo');
  assert.equal(next.areas.some((area) => area.id === 'nebula.lost-signals'), false);
  assert.equal(next.areas.find((area) => area.id === 'area-1').parentId, null, 'потомок удалённого объекта поднят наверх');
  assert.deepEqual(next.groups[0].areaIds, ['nebula.fog-echos']);
  assert.deepEqual(validateSectorAreas(next).errors, []);
});

test('объект границ не может занять идентификатор обычной области', () => {
  const plain = createArea({ id: 'nebula.custom-1', name: 'Обычная', rings: [SQUARE] });
  const base = { ...doc, areas: [...doc.areas, plain] };
  const bounds = boundsFromAreas(base);
  const nebula = { id: 'nebula.custom-1', kind: 'nebula', label: 'Туманность 1', style: { strokeWidth: 2, dash: [], color: 'nebula' }, points: SQUARE };
  assert.throws(() => withBoundsInAreas(base, { ...bounds, bounds: [...bounds.bounds, nebula] }), /уже занят/);
});

test('вспомогательные вершины, вышедшие за кольцо после правки формы, отбрасываются', () => {
  const broken = {
    ...doc,
    areas: doc.areas.map((area) => (area.id === 'sector.outline'
      ? { ...area, boundary: { ...area.boundary, soft: [2, 999] } }
      : area)),
  };
  assert.deepEqual(boundsFromAreas(broken).bounds[0].soft, [2]);
});

test('контракт: гало открыто, сектор и туманность замкнуты, у объекта одно кольцо', () => {
  const swap = (id, patch) => ({ ...doc, areas: doc.areas.map((area) => (area.id === id ? { ...area, ...patch } : area)) });
  assert.match(validateSectorAreas(swap('halo.dashed', { closed: true })).errors.join(' '), /гало — открытая линия/);
  const sector = doc.areas[0];
  assert.match(validateSectorAreas(swap('sector.outline', { rings: [sector.rings[0], SQUARE] })).errors.join(' '), /ровно одно кольцо/);
  const stroked = swap('nebula.fog-echos', { strokes: [{ id: 'stroke-9', points: SQUARE, closed: true }] });
  assert.match(validateSectorAreas(stroked).warnings.join(' '), /штрихи объекта границ/);
  assert.throws(() => parseSectorAreas({ ...JSON.parse(JSON.stringify(doc)), areas: [{ ...JSON.parse(JSON.stringify(sector)), boundary: { kind: 'ring', style: sector.boundary.style } }] }), /вид объекта/);
  assert.equal(boundaryLabel(doc.areas[1]), 'гало (открытая линия) · линия 2, пунктир 12/8');
  assert.equal(boundaryLabel(createArea({ id: 'a', name: 'a', rings: [SQUARE] })), null);
});

test('объект границ выбирается кликом только у линии, а не по всей площади', () => {
  const sector = doc.areas[0];
  const [x0, y0] = sector.rings[0][0];
  assert.equal(pointHitsArea(sector, x0 + 1, y0, 20), true, 'у линии — попадание');
  assert.equal(pointHitsArea(sector, 5000, 5000, 20), false, 'внутри сектора — мимо');
  assert.equal(pointHitsArea(sector, x0 + 1, y0, 0), false, 'без допуска объект границ не выбирается');
  const plain = createArea({ id: 'area-1', name: 'Обычная', rings: [SQUARE] });
  assert.equal(pointHitsArea(plain, 1500, 1500, 0), true, 'обычная область — по площади, как прежде');
});
