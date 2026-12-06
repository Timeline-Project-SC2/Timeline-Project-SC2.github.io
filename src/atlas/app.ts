/*!
 * Map Atlas — точка входа интерфейса атласа.
 * Статика без зависимостей: процедурное поле сектора (WebGL2 + CPU-фолбэк),
 * маркеры систем, поиск, каталог, досье и слой подписей карты.
 *
 * Данные: /data/meta.json, /data/systems.json, /data/planets.json,
 *         /data/system-overrides.json, /data/map-labels.json.
 * Пути от корня сайта: страницы лежат в site/<страница>/, общий код — в
 * site/shared/. До загрузки данных и при недоступности поля рисуется схема.
 */

import {
  CONFIG,
  cssVar,
  escapeHtml,
  qs,
  readJSON,
  resolveFieldStyle,
  writeJSON,
} from './config.ts';
import type {
  AtlasElements,
  AtlasKernel,
  AtlasRuntime,
  AtlasSkin,
  AtlasState,
  AtlasTheme,
} from './config.ts';
import { createCanvasRenderer } from './canvas-renderer.ts';
import { createCatalogPanel } from './catalog-panel.ts';
import { createCoordsReadout, parseMapLink, scaleForVisibleWidth } from './coords-readout.ts';
import { createDataLoader } from './data-loader.ts';
import { createDossierCard, requestedSystemFrame } from './dossier-card.ts';
import { createSectorField } from './sector-field.ts';
import {
  FLIGHT_MARKER_DIM,
  createFlight,
  currentFlightPoint,
  planArrowTrip,
  planClickFlight,
} from './sector-flight.ts';
import { createSectorArrows } from './sector-arrows.ts';
import { addressOf, formatAddress } from './sector-address.ts';
import { bindSectorAdminGate, isAdminUiTarget } from './sector-admin-gate.ts';
import { createSectorAreasEditorUi } from './sector-areas-editor-ui.ts';
import { createSectorBoundsEditUi } from './sector-bounds-edit-ui.ts';
import { changedBoundaryIds, withBoundsInAreas } from './sector-areas-bounds.ts';
import { commitDocChange } from './sector-areas-editor.ts';
import { createSectorAreasHierarchyUi } from './sector-areas-hierarchy-ui.ts';
import { createSectorPropertyRequestUi } from './sector-property-request-ui.ts';
import type { SectorBoundsEditUiApi } from './sector-bounds-edit-ui.ts';
// Единственный источник текста справки: файл руководства администратора.
import sectorAreasHelp from '../../docs/admins/sector-areas-editor.md?raw';
import type { SectorAreasEditorUiApi } from './sector-areas-editor-ui.ts';

const doc = document;

const state: AtlasState = {
  meta: null,
  systemsRaw: [], // базовый каталог систем
  systems: [], // разрешённые системы (база + оверрайды из data/system-overrides.json)
  planets: [],
  labels: [],
  overrides: null,
  systemsById: {},
  planetsById: {},
  planetByName: {},
  factionsByPlanet: {},
  order: { systems: [], planets: [] },
  tab: 'systems',
  catalogView: 'systems',
  query: '',
  listFactions: [],
  activeFactions: [],
  activeTypes: [],
  mapFaction: 'all',
  sortByCount: false,
  labelsOn: readJSON<boolean>(CONFIG.storage.labels, false) === true,
  hoverId: null,
  hoverPoiId: null,
  activeSystemId: null,
  activePlanetId: null,
  pinned: false,
  view: { scale: 1, tx: 0, ty: 0 },
  viewport: { w: 1, h: 1 },
  dpr: 1,
  travel: {
    enabled: false,
    freePointMode: false,
    ids: [],
    customPoints: {},
    nextFreePointId: 1,
    speedText: '100',
    returnEnabled: false,
    departureLocal: '',
    animationPreference: null,
    calculation: null,
    infoId: null,
    catalogWasOpen: false,
  },
};

const theme: AtlasTheme = {
  bg: cssVar('--bg', '#05080e'),
  accent: cssVar('--accent', '#b5d3fa'),
  accent2: cssVar('--accent-2', '#80a9da'),
  text: cssVar('--white', '#f5f8fc'),
  muted: cssVar('--muted', '#8996a8'),
  line: cssVar('--line-strong', 'rgba(172,194,221,.28)'),
  mono: cssVar('--mono', 'Consolas, monospace'),
};

const el = {} as AtlasElements;
const skin: AtlasSkin = {
  panelOffCanvas: false,
  panelBottomSheet: false,
  panelSidebar: false,
  panelOpen: false,
};
const runtime: AtlasRuntime = {
  renderQueued: false,
  toastTimer: null,
  loaderDismissed: false,
  fieldContextLost: false,
  coordinateReadoutEnabled: false,
  coordinatePointer: null,
  travelCore: window.TravelPlanner || null,
};

// Фабрики только определяют функции на общем kernel-объекте и ничего не
// вызывают при создании, поэтому сервисы можно безопасно собрать по очереди.
const kernel = {
  doc,
  state,
  theme,
  el,
  skin,
  runtime,
  canvas: null,
  ctx: null,
  fieldCanvas: null,
  field: null,
} as unknown as AtlasKernel;

kernel.data = createDataLoader(kernel);
kernel.renderer = createCanvasRenderer(kernel);
kernel.catalog = createCatalogPanel(kernel);
kernel.dossier = createDossierCard(kernel);
kernel.coords = createCoordsReadout(kernel);
kernel.app = { toast, layoutMapControls, resize, dismissTimelineLoader };
const flight = createFlight(kernel);
let sectorArrows: ReturnType<typeof createSectorArrows> | null = null;

// Приглушение маркеров (`§6.4`, долг SW-3F): в `anticipation` цель полёта
// остаётся яркой, остальные гаснут до 0,35. Любая другая фаза — включая
// `idle` после прибытия и после `cancel()` — возвращает штатные 1 / 0,66.
flight.onPhaseChange(function (phase, targetId): void {
  if (phase === 'anticipation') kernel.renderer.setFlightDim(targetId, FLIGHT_MARKER_DIM);
  else kernel.renderer.setFlightDim(null, 1);
});

function startFlightTo(systemId: string, arrowTrip = false): void {
  const target = state.systemsById[systemId];
  if (!target?.coord) return;
  const from = currentFlightPoint(kernel);
  const to = { x: target.coord[0], y: target.coord[1], level: 9, id: target.id };
  const screenTarget = kernel.renderer.toScreen(to.x, to.y);
  const currentDistance = Math.hypot(screenTarget.x - state.viewport.w / 2, screenTarget.y - state.viewport.h / 2);
  if (from.level >= 8 && currentDistance <= 0.5) {
    toast('Enter — войти в систему');
    return;
  }
  const plan = arrowTrip ? planArrowTrip(from, to) : planClickFlight(from, to);
  flight.flyTo(plan, function (): void {
    kernel.dossier.selectSystem(systemId, { center: false, pin: true, forceDetail: true });
    sectorArrows?.refresh();
  });
  const arrows = doc.querySelector<HTMLElement>('.sector-arrows');
  if (arrows) arrows.classList.add('is-flying');
}

/* ------------------------------------------------------------------ загрузочный экран */

// Экран загрузки уходит сразу, как страница готова: искусственной паузы нет.
// Вызывается после первой отрисовки canvas (см. boot) и по таймауту-страховке.

/* Очередь уведомлений, ожидающих снятия шторки. Пока шторка перекрывает карту,
   печать не начинается; после фактического снятия каждое сообщение запускается
   ровно один раз. Проверка идёт по реальному состоянию DOM (is-hidden/отсутствие),
   а не только по флагу loaderDismissed, так как флаг выставляется в начале
   затухания (is-leaving), а шторка ещё полупрозрачно перекрывает текст. */
let pendingAdminNotices: Array<() => void> = [];
let loaderObserver: MutationObserver | null = null;

function isTimelineLoaderGone(): boolean {
  const loader = doc.getElementById('timelineLoader');
  if (!loader) return true;
  if (loader.classList.contains('is-hidden')) return true;
  return false;
}

function flushPendingAdminNotices(): void {
  if (pendingAdminNotices.length === 0) return;
  const pending = pendingAdminNotices.slice();
  pendingAdminNotices = [];
  for (const show of pending) show();
  if (loaderObserver) {
    loaderObserver.disconnect();
    loaderObserver = null;
  }
}

function ensureLoaderObserver(): void {
  if (loaderObserver) return;
  const Observer = (typeof MutationObserver !== 'undefined' ? MutationObserver : (doc.defaultView as unknown as { MutationObserver?: typeof MutationObserver } | null)?.MutationObserver) as typeof MutationObserver | undefined;
  if (!Observer) return;
  loaderObserver = new Observer(function (): void {
    if (isTimelineLoaderGone()) flushPendingAdminNotices();
  });
  const target = doc.documentElement;
  if (target) {
    loaderObserver.observe(target, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'aria-hidden', 'hidden'] });
  }
}

function scheduleAdminNotice(show: () => void): void {
  if (isTimelineLoaderGone()) {
    show();
    return;
  }
  pendingAdminNotices.push(show);
  ensureLoaderObserver();
}

function dismissTimelineLoader(): void {
  if (runtime.loaderDismissed) return;
  const loader = doc.getElementById('timelineLoader');
  if (!loader) {
    runtime.loaderDismissed = true;
    flushPendingAdminNotices();
    return;
  }
  runtime.loaderDismissed = true;
  loader.classList.add('is-leaving');
  window.setTimeout(function (): void {
    loader.classList.add('is-hidden');
    loader.setAttribute('aria-hidden', 'true');
    flushPendingAdminNotices();
  }, 480);
}

/* ------------------------------------------------------------------ модальные окна */

function openModal(node: HTMLElement): void { node.hidden = false; }
function closeModal(node: HTMLElement): void { node.hidden = true; }

// Старые демонстрационные Wiki-модали удалены вместе с их навигацией.

/* ------------------------------------------------------------------ уведомления и мелочи */

function toast(message: string): void {
  el.toast.textContent = message;
  el.toast.classList.add('visible');
  if (runtime.toastTimer !== null) window.clearTimeout(runtime.toastTimer);
  runtime.toastTimer = window.setTimeout(function (): void {
    el.toast.classList.remove('visible');
  }, 2600);
}

function applyAuthorizedTheme(): void {
  theme.bg = cssVar('--bg', theme.bg);
  theme.accent = cssVar('--accent', theme.accent);
  theme.accent2 = cssVar('--accent-2', theme.accent2);
  theme.text = cssVar('--text', theme.text);
  theme.muted = cssVar('--muted', theme.muted);
  theme.line = cssVar('--line-strong', theme.line);
  theme.mono = cssVar('--mono', theme.mono);
  if (kernel.ctx) kernel.renderer.requestRender();
}

function applyLabelsToggle(): void {
  const label = state.labelsOn ? 'Скрыть подписи карты' : 'Показать подписи карты';
  el.labelsToggle.setAttribute('aria-pressed', String(state.labelsOn));
  el.labelsToggle.setAttribute('title', label);
  el.labelsToggle.setAttribute('aria-label', label);
  writeJSON(CONFIG.storage.labels, state.labelsOn);
  kernel.renderer.requestRender();
}

function layoutMapControls(): void {
  // досье шире, чем остальные элементы: сдвигаем кнопки масштаба влево,
  // иначе панель их перекрывает (так задумано в CSS обеих тем)
  const node = qs('.map-controls');
  if (!node) return;
  let offset = 0;
  const narrowTravelLayout = window.matchMedia && window.matchMedia('(max-width: 599px)').matches;
  if (state.travel.enabled && !narrowTravelLayout) offset = 382;
  if (!state.travel.enabled && !el.detailPanel.hidden) {
    const stage = el.mapStage.getBoundingClientRect();
    const panel = el.detailPanel.getBoundingClientRect();
    if (stage.right - panel.left < stage.width * 0.9) {
      offset = Math.max(0, Math.round(stage.right - panel.left) + 6);
    }
  }
  node.style.right = (14 + offset) + 'px';
}

function resize(): void {
  kernel.catalog.updateSearchHintDistance();
  const rect = el.mapStage.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  layoutMapControls();
  if (w === state.viewport.w && h === state.viewport.h && dpr === state.dpr) return;

  // Точка мира, которая была в центре экрана, остаётся в центре: при любом
  // изменении размера (окно, панель, клавиатура телефона) карта не «уезжает».
  let keep = null;
  if (state.viewport.w > 1 && state.viewport.h > 1 && state.view.scale > 0) {
    keep = kernel.renderer.toWorld(state.viewport.w / 2, state.viewport.h / 2);
  }

  state.viewport.w = w;
  state.viewport.h = h;
  state.dpr = dpr;
  const canvas = kernel.canvas!;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';

  if (keep) {
    state.view.tx = w / 2 - keep.x * state.view.scale;
    state.view.ty = h / 2 - keep.y * state.view.scale;
  }
  kernel.renderer.clampView();
  kernel.renderer.requestRender();
}

/* ------------------------------------------------------------------ привязка интерфейса */

function cacheElements(): void {
  const ids = [
    'searchInput', 'clearSearch', 'suggestions', 'searchWrap', 'searchHintViewport', 'searchHintTrack', 'mapFactionFilter', 'mapStage', 'mapCanvas',
    'leftPanel', 'closePanel', 'toggleSidePanel', 'filters', 'filterResultCount', 'filterIndicator',
    'catalogSectionDropdown', 'catalogSectionSummary', 'catalogSectionSummaryCount',
    'catalogListDropdown', 'listCaption', 'sortButton', 'catalogList', 'detailPanel',
    'detailType', 'detailContent', 'detailFooter', 'pinButton', 'closeDetail',
    'helpButton', 'closeHelp', 'helpModal', 'zoomIn', 'zoomOut', 'resetMap', 'zoomPercent', 'labelsToggle',
    'coordinateToggle', 'mapCoordinateReadout', 'toast', 'travelPanel', 'travelModeToggle', 'travelFreePointToggle',
    'travelTapeTop', 'travelTapeBottom', 'travelClose', 'travelCount', 'travelSpeed',
    'travelSpeedError', 'travelDeparture', 'travelReturn', 'travelAnimate', 'travelMotionNote',
    'travelStops', 'travelRouteHint', 'travelEmpty', 'travelSummary', 'travelLogPreview',
    'travelCopy', 'travelClear',
  ] as const;
  const byId = el as unknown as Record<string, HTMLElement | null>;
  ids.forEach(function (id): void {
    byId[id] = doc.getElementById(id);
  });
  el.legacyControls = qs('.legacy-controls');
  kernel.canvas = el.mapCanvas;
  kernel.ctx = kernel.canvas.getContext('2d');
}

function bindEvents(): void {
  // карта
  kernel.renderer.bindMapEvents();
  el.mapStage.addEventListener('pointerdown', function (): void {
    if (flight.active) flight.cancel();
    const arrows = doc.querySelector<HTMLElement>('.sector-arrows');
    if (arrows) arrows.classList.remove('is-flying');
  }, true);
  el.mapStage.addEventListener('wheel', function (): void { if (flight.active) flight.cancel(); }, true);
  el.mapCanvas.addEventListener('click', function (event): void {
    if (isEditorToolActive()) return;
    window.setTimeout(function (): void {
      if (isEditorToolActive()) return;
      const rect = el.mapCanvas.getBoundingClientRect();
      const sx = event.clientX - rect.left;
      const sy = event.clientY - rect.top;
      const nearby = state.systems.map(function (system) {
        if (!system.coord) return null;
        const screen = kernel.renderer.toScreen(system.coord[0], system.coord[1]);
        const distance = Math.hypot(screen.x - sx, screen.y - sy);
        return distance <= 24 ? { id: system.id, distance } : null;
      }).filter((item): item is { id: string; distance: number } => item !== null)
        .sort((a, b) => a.distance - b.distance);
      if (nearby[0]) startFlightTo(nearby[0].id);
    }, 0);
  });

  // Esc прерывает полёт даже при фокусе в поле ввода.
  doc.addEventListener('keydown', function (event): void {
    if (isAdminUiTarget(event.target)) return;
    if (event.key === 'Escape' && flight.active) flight.cancel();
  }, true);

  // управление
  el.zoomIn.addEventListener('click', function (): void {
    kernel.renderer.zoomAt(state.viewport.w / 2, state.viewport.h / 2, 1.45);
  });
  el.zoomOut.addEventListener('click', function (): void {
    kernel.renderer.zoomAt(state.viewport.w / 2, state.viewport.h / 2, 1 / 1.45);
  });
  el.resetMap.addEventListener('click', function (): void {
    kernel.coords.cancelPendingTravelTap();
    kernel.renderer.cancelAnimation();
    kernel.renderer.fitView();
    kernel.renderer.requestRender();
  });
  el.labelsToggle.addEventListener('click', function (): void {
    state.labelsOn = !state.labelsOn;
    applyLabelsToggle();
    toast(state.labelsOn ? 'Подписи карты включены' : 'Подписи карты скрыты');
  });

  kernel.coords.bind();
  kernel.catalog.bind();
  kernel.dossier.bind();

  // шапка и модальные окна
  el.helpButton.addEventListener('click', function (): void { openModal(el.helpModal); });
  el.closeHelp.addEventListener('click', function (): void { closeModal(el.helpModal); });
  el.helpModal.addEventListener('click', function (event): void {
    if (event.target === el.helpModal) closeModal(el.helpModal);
  });
  doc.querySelectorAll<HTMLElement>('.modal-backdrop').forEach(function (backdrop): void {
    backdrop.addEventListener('click', function (event): void {
      if (event.target === backdrop) closeModal(backdrop);
    });
  });

  // карта: фильтр по фракции
  el.mapFactionFilter.addEventListener('change', function (): void {
    state.mapFaction = el.mapFactionFilter.value;
    kernel.renderer.requestRender();
    const shownSystems = kernel.renderer.visibleSystems().length;
    const shownPois = kernel.renderer.visiblePointsOfInterest().length;
    toast('На карте: ' + shownSystems + ' систем · ' + shownPois + ' точек интереса');
  });

  // Старые демонстрационные разделы Wiki удалены: каталог теперь сам является навигацией.

  // клавиатура
  doc.addEventListener('keydown', function (event): void {
    const target = event.target as Element | null;
    const tag = (target?.tagName || '').toLowerCase();
    if (isAdminUiTarget(event.target) || tag === 'input' || tag === 'textarea' || tag === 'select'
      || target?.getAttribute('contenteditable') === 'true') return;
    if (event.key === 'Escape') {
      if (flight.active) { flight.cancel(); return; }
      if (!el.helpModal.hidden) { closeModal(el.helpModal); return; }
      kernel.dossier.clearDetail();
      return;
    }
    if (event.key === '/' || event.key === '?') { event.preventDefault(); el.searchInput.focus(); return; }
    if (event.key === '+' || event.key === '=') {
      kernel.renderer.zoomAt(state.viewport.w / 2, state.viewport.h / 2, 1.35);
      return;
    }
    if (event.key === '-' || event.key === '_') {
      kernel.renderer.zoomAt(state.viewport.w / 2, state.viewport.h / 2, 1 / 1.35);
      return;
    }
    if (event.key === '0') {
      kernel.coords.cancelPendingTravelTap();
      kernel.renderer.fitView();
      kernel.renderer.requestRender();
      return;
    }
    if (event.key === 'l' || event.key === 'д') {
      state.labelsOn = !state.labelsOn;
      applyLabelsToggle();
      return;
    }
    const pan = 60;
    if (event.key === 'ArrowLeft') { state.view.tx += pan; kernel.renderer.clampView(); kernel.renderer.requestRender(); }
    if (event.key === 'ArrowRight') { state.view.tx -= pan; kernel.renderer.clampView(); kernel.renderer.requestRender(); }
    if (event.key === 'ArrowUp') { state.view.ty += pan; kernel.renderer.clampView(); kernel.renderer.requestRender(); }
    if (event.key === 'ArrowDown') { state.view.ty -= pan; kernel.renderer.clampView(); kernel.renderer.requestRender(); }
  });

  window.addEventListener('hashchange', function (): void {
    kernel.dossier.applyHash();
    // `#system=<id>&frame=<S|O>`: кадр разобран и сохранён в `dossier-card.ts`.
    applySystemFrameRequest();
  });
  window.addEventListener('resize', resize);

  if (window.ResizeObserver) {
    const layoutObserver = new ResizeObserver(resize);
    layoutObserver.observe(el.mapStage);
    if (el.searchHintViewport) layoutObserver.observe(el.searchHintViewport);
  }
}

/* ------------------------------------------------------------------ запуск */

function initUI(): void {
  // в базовом и вики-скине управление подсказками и панелью лежит в скрытом блоке: показываем его
  if (el.legacyControls && window.innerWidth >= 700) el.legacyControls.hidden = false;
  applyLabelsToggle();

  const factions: Record<string, number> = {};
  state.systems.forEach(function (system): void {
    kernel.data.systemFactions(system).forEach(function (faction): void {
      factions[faction] = (factions[faction] || 0) + 1;
    });
  });
  let poiCount = 0;
  kernel.renderer.visiblePointsOfInterest().forEach(function (place): void {
    poiCount++;
    kernel.data.factionsOf(place).forEach(function (faction): void {
      factions[faction] = (factions[faction] || 0) + 1;
    });
  });
  const options = Object.keys(factions).sort(function (a, b): number {
    if (factions[b]! !== factions[a]!) return factions[b]! - factions[a]!;
    return a.localeCompare(b, 'ru');
  }).map(function (faction): string {
    return '<option value="' + escapeHtml(faction) + '">' + escapeHtml(faction) + ' · ' + factions[faction] + '</option>';
  }).join('');
  el.mapFactionFilter.innerHTML = '<option value="all">Все фракции · ' + (state.systems.length + poiCount) + '</option>' + options;
}

/**
 * Применяет кадр из ссылки `?at=<адрес>&lw=<видимая ширина>` (§7.7).
 *
 * Обратное преобразование адреса в точку живёт в `sector-address.ts`
 * (`parseAddress`/`centerOf`), здесь только камера. Без `lw` остаётся тот же
 * масштаб, что и у обычного перехода к точке.
 */
function applyMapLink(): void {
  const target = parseMapLink();
  if (!target) return;
  const scale = target.lw === null ? null : scaleForVisibleWidth(state.viewport, target.lw);
  kernel.renderer.centerOn(target.x, target.y, scale === null ? undefined : scale);
  kernel.renderer.requestRender();
}

/**
 * Каркас разбора `#system=<id>&frame=<S|O>` (§7.7).
 *
 * Параметр уже разобран `applyHash` и хранится в `dossier-card.ts`
 * (`requestedSystemFrame`). Системный кадр рисует волна SW-5, поэтому здесь нет
 * ни отрисовки, ни заглушки: только отметка на корневом узле, по которой SW-5
 * заберёт запрос.
 */
function applyFlyLink(): void {
  const requested = new URLSearchParams(window.location.search).get('fly');
  if (!requested) return;
  const normalized = requested.replace(/\s+/g, '').replace(/\./g, '·').toUpperCase();
  const target = state.systems.find(function (system): boolean {
    if (!system.coord) return false;
    return formatAddress(addressOf(system.coord[0], system.coord[1])).replace(/\s+/g, '').toUpperCase() === normalized;
  });
  if (target) startFlightTo(target.id, true);
}

function applySystemFrameRequest(): void {
  const request = requestedSystemFrame(kernel);
  if (!request) {
    doc.documentElement.removeAttribute('data-system-frame');
    doc.documentElement.removeAttribute('data-system-frame-id');
    return;
  }
  doc.documentElement.setAttribute('data-system-frame', request.frame);
  doc.documentElement.setAttribute('data-system-frame-id', request.systemId);
}

/* Редактор границ есть только в админской копии сектора: панель
 * `[data-admin-editor]` существует лишь в ней. Данные редактор берёт из общего
 * состояния карты, поэтому правки видны сразу — тем же рендером и на той же
 * канве, что и публичный `/sector/`. */
let areasEditor: SectorAreasEditorUiApi | null = null;
let lineEditor: SectorBoundsEditUiApi | null = null;
let hierarchyEditor: ReturnType<typeof createSectorAreasHierarchyUi> | null = null;
/**
 * Снимок состояний инструментов до включения очередного: выключение возвращает
 * ровно его, без перекрёстного восстановления (общие флаги «что было до меня»
 * в каждом модуле зацикливали включение/выключение — дефект B5.1 ревью).
 */
let savedTools = { areas: false, lines: false, hierarchy: false };
/** Признак программного переключения инструментов: защита от рекурсии. */
let switchingTools = false;

function isEditorToolActive(): boolean {
  return (areasEditor !== null && areasEditor.enabled())
    || (lineEditor !== null && lineEditor.enabled())
    || (hierarchyEditor !== null && hierarchyEditor.enabled());
}

function snapshotTools(activating: 'areas' | 'lines' | 'hierarchy'): void {
  savedTools = {
    areas: activating !== 'areas' && areasEditor !== null && areasEditor.enabled(),
    lines: activating !== 'lines' && lineEditor !== null && lineEditor.enabled(),
    hierarchy: activating !== 'hierarchy' && hierarchyEditor !== null && hierarchyEditor.enabled(),
  };
}

function disableOtherTools(except: 'areas' | 'lines' | 'hierarchy'): void {
  switchingTools = true;
  try {
    if (except !== 'areas' && areasEditor !== null && areasEditor.enabled()) areasEditor.setEnabled(false);
    if (except !== 'lines' && lineEditor !== null && lineEditor.enabled()) lineEditor.setEnabled(false);
    if (except !== 'hierarchy' && hierarchyEditor !== null && hierarchyEditor.enabled()) hierarchyEditor.setEnabled(false);
  } finally {
    switchingTools = false;
  }
}

function restoreSnapshot(deactivated: 'areas' | 'lines' | 'hierarchy'): void {
  const next = savedTools;
  savedTools = { areas: false, lines: false, hierarchy: false };
  switchingTools = true;
  try {
    if (deactivated !== 'areas' && next.areas) areasEditor?.setEnabled(true);
    if (deactivated !== 'lines' && next.lines) lineEditor?.setEnabled(true);
    if (deactivated !== 'hierarchy' && next.hierarchy) hierarchyEditor?.setEnabled(true);
  } finally {
    switchingTools = false;
  }
}

function bindSectorAreasEditor(): void {
  const panel = qs<HTMLElement>('[data-admin-editor]');
  if (panel === null) return;
  areasEditor = createSectorAreasEditorUi({
    kernel,
    panel,
    // Перехват рисования вешается на стадию карты: она родитель канвы, и её
    // фаза перехвата срабатывает раньше обработчиков панорамы на канве.
    stage: el.mapStage,
    canvas: el.mapCanvas,
    helpText: sectorAreasHelp,
    // Линейная правка активна — Ctrl+Z и Ctrl+Shift+Z уступают модулю линий.
    isLineMode: () => lineEditor !== null && lineEditor.enabled(),
    // Ручное включение рисования выключает остальные инструменты стадии карты:
    // одновременно работает ровно один (включение — через общий переключатель).
    onEnableChange: (enabled) => {
      if (switchingTools) return;
      if (enabled) {
        savedTools = { areas: false, lines: false, hierarchy: false };
        disableOtherTools('areas');
      }
    },
    onSessionChange: () => {
      lineEditor?.refresh();
      hierarchyEditor?.refresh();
    },
    // Итог отмены/повтора показываем в блоке иерархии: журнал у редактора и
    // иерархии общий, а строка журнала редактора видна только на её экране.
    onHistory: (_kind, message) => {
      hierarchyEditor?.notify(message);
    },
  });
  // Правка линий: отдельный модуль в своей секции панели. Инструменты взаимо-
  // исключающие, но состояние рисования возвращается **прежним**, а не
  // принудительно включённым: выключив «Правку линий», пользователь должен
  // получить тот инструмент, который у него был до включения.
  lineEditor = createSectorBoundsEditUi({
    kernel,
    panel,
    stage: el.mapStage,
    canvas: el.mapCanvas,
    onActivate: () => {
      if (switchingTools) return;
      snapshotTools('lines');
      disableOtherTools('lines');
    },
    onDeactivate: () => {
      if (switchingTools) return;
      restoreSnapshot('lines');
    },
    // Границы живут в документе областей (решение sector-bounds-in-areas):
    // правка «Линий» записывается туда одной записью общего журнала, и
    // «Сохранение» выгружает её вместе с остальными областями.
    onDocChange: (bounds) => {
      if (areasEditor === null) return 'редактор областей не готов.';
      const current = areasEditor.session();
      let nextDoc;
      try {
        nextDoc = withBoundsInAreas(current.doc, bounds);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      if (nextDoc === current.doc) return null;
      const ids = changedBoundaryIds(current.doc, nextDoc);
      areasEditor.applySession(commitDocChange(current, nextDoc, {
        kind: 'bounds',
        areaId: ids.length === 1 ? (ids[0] ?? null) : null,
        mode: null,
        note: 'Границы изменены на экране «Линии»: ' + (ids.length > 0 ? ids.join(', ') : 'порядок объектов'),
      }));
      return null;
    },
  });
  // Иерархия областей: якорная правка контуров, группы и сочетания пар.
  // Три инструмента на одной стадии карты взаимоисключающие: включение
  // иерархии выключает рисование и правку линий, выключение возвращает
  // их прежние состояния.
  hierarchyEditor = createSectorAreasHierarchyUi({
    kernel,
    panel,
    stage: el.mapStage,
    canvas: el.mapCanvas,
    areas: {
      getSession: () => {
        if (areasEditor === null) throw new Error('Редактор областей не инициализирован');
        return areasEditor.session();
      },
      applySession: (next) => {
        areasEditor?.applySession(next);
        lineEditor?.refresh();
        hierarchyEditor?.refresh();
      },
    },
    onActivate: () => {
      if (switchingTools) return;
      snapshotTools('hierarchy');
      disableOtherTools('hierarchy');
    },
    onDeactivate: () => {
      if (switchingTools) return;
      restoreSnapshot('hierarchy');
    },
  });
  areasEditor.refresh();
  lineEditor.refresh();
  hierarchyEditor.refresh();
}

function boot(): void {
  cacheElements();
  bindSectorAdminGate(doc, applyAuthorizedTheme, scheduleAdminNotice);
  kernel.catalog.updateSearchHintDistance();
  // Страховка: экран аутентификации не должен зависнуть даже при сетевой ошибке.
  window.setTimeout(dismissTimelineLoader, 8000);

  if (!kernel.ctx) {
    doc.body.insertAdjacentHTML('beforeend', '<div class="data-error">Браузер не поддерживает canvas — карта недоступна.</div>');
    dismissTimelineLoader();
    return;
  }

  // Поле живёт на собственном offscreen-канвасе: потеря WebGL-контекста на нём
  // не повреждает 2D-контекст основного #mapCanvas.
  const fieldCanvas = doc.createElement('canvas');
  const field = createSectorField(fieldCanvas, { style: resolveFieldStyle() });
  const onFieldContextLost = function (): void {
    runtime.fieldContextLost = true;
    kernel.renderer.requestRender();
  };
  const onFieldContextRestored = function (): void {
    runtime.fieldContextLost = false;
    kernel.renderer.requestRender();
  };
  fieldCanvas.addEventListener('webglcontextlost', onFieldContextLost);
  fieldCanvas.addEventListener('webglcontextrestored', onFieldContextRestored);
  kernel.fieldCanvas = fieldCanvas;
  kernel.field = field;

  const disposeField = function (): void {
    fieldCanvas.removeEventListener('webglcontextlost', onFieldContextLost);
    fieldCanvas.removeEventListener('webglcontextrestored', onFieldContextRestored);
    if (!kernel.field) return;
    kernel.field.dispose();
    kernel.field = null;
    kernel.fieldCanvas = null;
  };
  window.addEventListener('pagehide', disposeField);
  window.addEventListener('beforeunload', disposeField);

  kernel.catalog.detectSkin();
  bindEvents();
  kernel.propertyRequest = createSectorPropertyRequestUi(kernel);
  kernel.propertyRequest.bind();

  kernel.data.loadDataset().then(function (data): void {
    state.meta = data.meta || {};
    state.systemsRaw = data.systems || [];
    state.planets = data.planets || [];
    state.overrides = data.overrides || { systems: {} };
    state.labels = data.labels || [];

    kernel.data.buildModel();
    kernel.coords.initializeTravelPlanner();
    resize();
    kernel.renderer.fitView();
    initUI();
    kernel.catalog.renderFilters();
    bindSectorAreasEditor();
    kernel.catalog.renderCatalog();

    kernel.dossier.applyHash();
    // Кадр точки из `?at=<адрес>&lw=<ширина>` применяется после загрузки данных:
    // до неё центрировать нечего, а `mapSize` ещё неизвестен.
    applyMapLink();
    sectorArrows = createSectorArrows(kernel, function (system): void {
      if (system.coord) startFlightTo(system.id, true);
    });
    sectorArrows.refresh();
    applyFlyLink();
    applySystemFrameRequest();
    kernel.coords.updateZoomReadout();
    kernel.renderer.requestRender();
    // Два кадра дают canvas отрисоваться под лоад-скрином без белого всплеска.
    window.requestAnimationFrame(function (): void {
      window.requestAnimationFrame(dismissTimelineLoader);
    });

    if (!state.systems.length) {
      doc.body.insertAdjacentHTML('beforeend',
        '<div class="data-error">Не удалось прочитать <code>/data/systems.json</code>. ' +
        'Откройте сайт через HTTP-сервер (не <code>file://</code>): например <code>python3 -m http.server 8080</code>.</div>');
    }
  }).catch(function (error: unknown): void {
    console.error('Не удалось загрузить данные карты:', error);
    dismissTimelineLoader();
    doc.body.insertAdjacentHTML('beforeend', '<div class="data-error" role="alert">Не удалось загрузить данные карты. Обновите страницу или обратитесь к администратору.</div>');
  });
}

if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', boot);
else boot();
