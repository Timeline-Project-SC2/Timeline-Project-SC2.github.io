/* Слияние контуров («Формировать границы по новым изменениям») и нейтральный
 * слой: геометрия объединения, команда добавления штриха и стиль слоя. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { cleanRing, ringsTouch, signedArea, unionRings } from '../src/atlas/sector-areas-union.ts';
import {
  addStrokeToArea,
  createEditorSession,
  mergeStrokeIntoStrokes,
  recordCompletedStroke,
  setMergeStrokes,
  undo,
} from '../src/atlas/sector-areas-editor.ts';
import { MODES, emptySectorAreasDoc, parseSectorAreas, validateSectorAreas } from '../src/atlas/sector-areas-contract.ts';
import { createFactionPalette, parseFactionCsv, stateStyle } from '../src/atlas/sector-areas-color.ts';
import { createDefaultState } from '../src/atlas/sector-areas-editor-ui.ts';
import { modeLabel } from '../src/atlas/sector-areas-registry.ts';

const sq = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const area = (ring) => Math.abs(signedArea(ring));
/** Кольцо как множество вершин без учёта начала обхода. */
const vertexSet = (ring) => new Set(ring.map(([x, y]) => `${x},${y}`));

/* ------------------------------------------------------------- геометрия */

test('объединение: две перекрывающиеся фигуры дают один контур без внутренних линий', () => {
  // Пример владельца: квадрат накладывается на соседний со сдвигом.
  const { outers, holes } = unionRings([sq(0, 3, 4, 7), sq(3, 0, 7, 4)]);
  assert.equal(outers.length, 1);
  assert.equal(holes.length, 0);
  assert.equal(outers[0].length, 8, 'ступенчатый контур из восьми вершин');
  assert.equal(area(outers[0]), 16 + 16 - 1, 'площадь объединения = сумма минус перекрытие');
  assert.deepEqual(vertexSet(outers[0]), new Set(['0,3', '3,3', '3,0', '7,0', '7,4', '4,4', '4,7', '0,7']));
});

test('объединение: общее ребро, вложенность, совпадение и касание в точке', () => {
  const shared = unionRings([sq(0, 0, 10, 10), sq(10, 0, 20, 10)]);
  assert.equal(shared.outers.length, 1);
  assert.deepEqual(vertexSet(shared.outers[0]), new Set(['0,0', '20,0', '20,10', '0,10']), 'общая линия и лишние вершины убраны');

  const partial = unionRings([sq(0, 0, 10, 10), sq(10, 5, 20, 15)]);
  assert.equal(partial.outers.length, 1);
  assert.equal(area(partial.outers[0]), 200);

  const nested = unionRings([sq(0, 0, 10, 10), sq(2, 2, 4, 4)]);
  assert.deepEqual(nested.outers.map(area), [100]);

  const same = unionRings([sq(0, 0, 10, 10), [...sq(0, 0, 10, 10)].reverse()]);
  assert.deepEqual(same.outers.map(area), [100], 'обход по и против часовой стрелки не важен');

  const corner = unionRings([sq(0, 0, 10, 10), sq(10, 10, 20, 20)]);
  assert.deepEqual(corner.outers.map(area), [100, 100], 'касание в точке — два простых кольца');
});

test('объединение: пустота внутри рамки возвращается дыркой, кривые и треугольники сливаются', () => {
  const frame = unionRings([sq(0, 0, 30, 10), sq(0, 20, 30, 30), sq(0, 0, 10, 30), sq(20, 0, 30, 30)]);
  assert.deepEqual(frame.outers.map(area), [900]);
  assert.deepEqual(frame.holes.map(area), [100]);

  const triangle = unionRings([[[0, 0], [10, 0], [5, 8]], sq(4, 4, 12, 12)]);
  assert.equal(triangle.outers.length, 1);

  const circle = (cx, cy, r, n = 120) => Array.from({ length: n }, (_, i) => [cx + r * Math.cos((i / n) * 2 * Math.PI), cy + r * Math.sin((i / n) * 2 * Math.PI)]);
  const circles = unionRings([circle(100, 100, 50), circle(150, 100, 50), circle(125, 140, 50)]);
  assert.equal(circles.outers.length, 1);
  assert.equal(circles.holes.length, 0);
  const single = area(circle(0, 0, 50));
  assert.ok(area(circles.outers[0]) > single * 1.5 && area(circles.outers[0]) < single * 3);
});

test('объединение: вырожденные кольца пропускаются, касание определяется честно', () => {
  assert.equal(cleanRing([[0, 0], [5, 0], [10, 0]]), null, 'отрезок без площади');
  assert.deepEqual(unionRings([[[0, 0], [1, 0]]]), { outers: [], holes: [] });
  assert.equal(ringsTouch(sq(0, 0, 10, 10), sq(10, 10, 20, 20)), true, 'общая вершина');
  assert.equal(ringsTouch(sq(0, 0, 10, 10), sq(10, 2, 20, 4)), true, 'общий участок ребра');
  assert.equal(ringsTouch(sq(0, 0, 10, 10), sq(2, 2, 3, 3)), true, 'вложенность');
  assert.equal(ringsTouch(sq(0, 0, 10, 10), sq(11, 0, 20, 10)), false, 'зазор');
});

/* ---------------------------------------------------------------- команда */

/** Область со штрихами; `merge` — рисовать их с включённым переключателем. */
function sessionWithArea(strokes, merge = false) {
  const doc = emptySectorAreasDoc();
  let session = setMergeStrokes(createEditorSession(doc), merge);
  session = recordCompletedStroke(session, {
    stroke: strokes[0],
    areaIdIfNew: 'area-1',
    areaNameIfNew: 'Прямоугольник 1',
    state: createDefaultState('state-area-1', 'political'),
  });
  for (const stroke of strokes.slice(1)) session = recordCompletedStroke(session, { stroke });
  return setMergeStrokes(session, false);
}

const S = (id, ring, extra = {}) => ({ id, points: ring, closed: true, width: 8, ...extra });

test('слияние выключено по умолчанию: рисование идёт штрих за штрихом, как прежде', () => {
  const session = sessionWithArea([S('stroke-1', sq(1000, 1300, 1400, 1700)), S('stroke-2', sq(1300, 1000, 1700, 1400))]);
  assert.equal(createEditorSession(emptySectorAreasDoc()).mergeStrokes, undefined);
  assert.equal(session.doc.areas[0].strokes.some((s) => s.merge === true), false, 'обычные штрихи не помечены');
  assert.deepEqual(session.doc.areas[0].strokes.map((s) => s.id), ['stroke-1', 'stroke-2']);
});

test('слияние включено: наложенная фигура и прежняя становятся одним контуром одной командой', () => {
  let session = sessionWithArea([S('stroke-1', sq(1000, 1300, 1400, 1700))], true);
  assert.equal(session.doc.areas[0].strokes[0].merge, true, 'первая фигура режима слияния помечена');
  session = setMergeStrokes(session, true);
  const before = session.past.length;
  session = recordCompletedStroke(session, { stroke: S('stroke-5', sq(1300, 1000, 1700, 1400), { width: 12 }) });
  const strokes = session.doc.areas[0].strokes;
  assert.equal(strokes.length, 1);
  assert.equal(strokes[0].id, 'stroke-1', 'контур сохраняет id первого штриха');
  assert.equal(strokes[0].width, 12, 'толщина — нового штриха');
  assert.equal(strokes[0].points.length, 8);
  assert.equal(strokes[0].merge, true);
  assert.equal(area(strokes[0].points), 160000 + 160000 - 10000);
  assert.equal(session.past.length, before + 1, 'одна запись истории');
  const last = session.doc.events.at(-1);
  assert.equal(last.kind, 'stroke');
  assert.match(last.note, /слит с 1 штрих\(ами\).*внутренние границы убраны/u);
  assert.deepEqual(validateSectorAreas(session.doc).errors, []);

  const undone = undo(session);
  assert.deepEqual(undone.doc.areas[0].strokes.map((s) => s.id), ['stroke-1'], 'отмена возвращает прежний штрих');
  assert.equal(undone.doc.areas[0].strokes[0].points.length, 4);
});

test('слияние: несвязанные фигуры и открытые линии не трогаются, мост сливает обе стороны', () => {
  const line = { id: 'stroke-3', points: [[100, 100], [900, 900]], closed: false };
  let session = sessionWithArea([
    S('stroke-1', sq(1000, 1000, 1200, 1200)),
    S('stroke-2', sq(1400, 1000, 1600, 1200)),
    line,
    S('stroke-4', sq(5000, 5000, 5100, 5100)),
  ], true);
  session = setMergeStrokes(session, true);
  session = recordCompletedStroke(session, { stroke: S('stroke-9', sq(1150, 1050, 1450, 1150)) });
  const strokes = session.doc.areas[0].strokes;
  assert.deepEqual(strokes.map((s) => s.id), ['stroke-1', 'stroke-3', 'stroke-4']);
  assert.equal(area(strokes[0].points), 40000 + 40000 + (1400 - 1200) * 100, 'мост соединил две фигуры');
  assert.deepEqual(strokes[1], line, 'открытая линия без изменений');
  assert.deepEqual(strokes[2].points, sq(5000, 5000, 5100, 5100), 'далёкая фигура без изменений');
});

test('слияние: фигура вдали от прежних добавляется обычным штрихом; пустота закрывается и это видно в журнале', () => {
  let session = setMergeStrokes(sessionWithArea([S('stroke-1', sq(0, 0, 100, 100))], true), true);
  session = recordCompletedStroke(session, { stroke: S('stroke-2', sq(500, 500, 600, 600)) });
  assert.deepEqual(session.doc.areas[0].strokes.map((s) => s.id), ['stroke-1', 'stroke-2']);
  assert.match(session.doc.events.at(-1).note, /^Добавлен штрих stroke-2/u);

  let frame = setMergeStrokes(sessionWithArea([
    S('stroke-1', sq(0, 0, 300, 100)),
    S('stroke-2', sq(0, 200, 300, 300)),
    S('stroke-3', sq(0, 0, 100, 300)),
  ], true), true);
  frame = recordCompletedStroke(frame, { stroke: S('stroke-4', sq(200, 0, 300, 300)) });
  const strokes = frame.doc.areas[0].strokes;
  assert.equal(strokes.length, 1);
  assert.equal(area(strokes[0].points), 90000, 'рамка стала сплошным квадратом');
  assert.match(frame.doc.events.at(-1).note, /внутренние пустоты закрыты \(1\)/u);
});

test('нарисованное без переключателя не меняется: новая фигура режима слияния не стирает прежние внутренние границы', () => {
  // Сценарий владельца: несколько наложенных фигур нарисованы без галки,
  // затем галка включена и внутри нарисована ещё одна.
  const old = [
    S('stroke-1', sq(0, 0, 600, 500)),
    S('stroke-2', sq(100, 100, 700, 400)),
    S('stroke-3', sq(300, -100, 900, 300)),
  ];
  let session = setMergeStrokes(sessionWithArea(old), true);
  session = recordCompletedStroke(session, { stroke: S('stroke-4', sq(200, 200, 500, 450)) });
  const strokes = session.doc.areas[0].strokes;
  assert.deepEqual(strokes.map((s) => s.id), ['stroke-1', 'stroke-2', 'stroke-3', 'stroke-4']);
  for (const [index, stroke] of old.entries()) assert.deepEqual(strokes[index].points, stroke.points, `${stroke.id} без изменений`);
  assert.equal(strokes[3].merge, true);
  assert.match(session.doc.events.at(-1).note, /^Добавлен штрих stroke-4/u);

  // Следующая фигура режима слияния сливается только с фигурой этого режима.
  session = recordCompletedStroke(session, { stroke: S('stroke-5', sq(450, 300, 650, 480)) });
  const after = session.doc.areas[0].strokes;
  assert.deepEqual(after.map((s) => s.id), ['stroke-1', 'stroke-2', 'stroke-3', 'stroke-4']);
  for (const [index, stroke] of old.entries()) assert.deepEqual(after[index].points, stroke.points, `${stroke.id} снова без изменений`);
  assert.equal(area(after[3].points), 300 * 250 + 200 * 180 - 50 * 150, 'слиты только две фигуры режима слияния');
  assert.match(session.doc.events.at(-1).note, /слит с 1 штрих/u);
});

test('признак режима слияния сохраняется в файле и читается обратно', () => {
  const session = sessionWithArea([S('stroke-1', sq(0, 0, 100, 100))], true);
  const reread = parseSectorAreas(JSON.parse(JSON.stringify(session.doc)));
  assert.equal(reread.areas[0].strokes[0].merge, true);
  const legacy = parseSectorAreas(JSON.parse(JSON.stringify(sessionWithArea([S('stroke-1', sq(0, 0, 100, 100))]).doc)));
  assert.equal('merge' in legacy.areas[0].strokes[0], false);
});

test('слияние снимает устаревшие якоря штрихов, а явный флаг команды работает без сессии', () => {
  let session = sessionWithArea([S('stroke-1', sq(0, 0, 100, 100), { merge: true })]);
  const anchored = {
    ...session.doc,
    areas: session.doc.areas.map((a) => ({ ...a, contourAnchors: [{ ringIndex: 0, anchors: [{ s: 0, point: [0, 0] }, { s: 0.5, point: [100, 100] }] }] })),
  };
  session = { ...session, doc: anchored };
  const merged = addStrokeToArea(session, { areaId: 'area-1', stroke: S('stroke-2', sq(50, 50, 150, 150)), merge: true });
  assert.deepEqual(merged.doc.areas[0].contourAnchors, []);
  const plain = addStrokeToArea(session, { areaId: 'area-1', stroke: S('stroke-2', sq(50, 50, 150, 150)) });
  assert.equal(plain.doc.areas[0].strokes.length, 2);
  assert.equal(plain.doc.areas[0].contourAnchors.length, 1);
  assert.equal(mergeStrokeIntoStrokes([], S('stroke-2', sq(0, 0, 1, 1))), null);
  assert.equal(mergeStrokeIntoStrokes([S('stroke-1', sq(0, 0, 10, 10))], S('stroke-2', sq(5, 5, 15, 15))), null, 'обычный штрих не сливается');
  assert.equal(mergeStrokeIntoStrokes([S('stroke-1', sq(0, 0, 10, 10))], { id: 'l', points: [[0, 0], [5, 5]], closed: false }), null);
});

/* --------------------------------------------------------- нейтральный слой */

test('нейтральный слой: есть в списке режимов, фракция не окрашивает, контракт предупреждает', async () => {
  assert.ok(MODES.includes('neutral'));
  assert.equal(modeLabel('neutral'), 'нейтральный');
  const doc = parseSectorAreas(await readFile(new URL('../data/sector-areas.json', import.meta.url), 'utf8'));
  assert.ok(doc.modes.includes('neutral'));

  const palette = createFactionPalette(parseFactionCsv(await readFile(new URL('../data/factions.csv', import.meta.url), 'utf8')));
  const state = { ...createDefaultState('state-1', 'neutral'), factionMode: 'single', factionIds: ['Доминион Терран'] };
  const neutral = stateStyle(state, { palette });
  const political = stateStyle({ ...state, mode: 'political' }, { palette });
  assert.deepEqual(neutral.base, [223, 231, 242], 'нейтральный цвет вместо фракционного');
  assert.notDeepEqual(political.base, neutral.base);
  assert.equal(neutral.animation, 'none');
  assert.deepEqual(neutral.dash, []);

  const withState = sessionWithArea([S('stroke-1', sq(0, 0, 100, 100))]).doc;
  const docNeutral = { ...withState, areas: withState.areas.map((a) => ({ ...a, states: [state] })) };
  const report = validateSectorAreas(docNeutral);
  assert.deepEqual(report.errors, []);
  assert.match(report.warnings.join(' '), /в нейтральном слое фракция не отображается/u);
  const clean = { ...withState, areas: withState.areas.map((a) => ({ ...a, states: [createDefaultState('state-1', 'neutral')] })) };
  assert.equal(validateSectorAreas(clean).warnings.some((w) => /нейтральном слое/u.test(w)), false);
});
