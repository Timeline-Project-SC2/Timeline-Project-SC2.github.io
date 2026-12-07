// Правка свойств точек в правой карточке (админская копия).
// Публичная карточка остаётся только для чтения; в редакторе поля
// редактируются там же, где показаны название, тип, фракция, описание и ссылка.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { factionFieldHtml } from '../src/atlas/dossier-card.ts';
import { createPropertySession, editProperty, undoProperty, redoProperty } from '../src/atlas/sector-property-session.ts';
import { preparePropertyDraft, restorePropertyDraft } from '../src/atlas/sector-property-draft.ts';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('в админской копии карточка редактируема, на публичной — только чтение', () => {
  const dossier = read('src/atlas/dossier-card.ts');
  // Признак админской копии: панель редактора есть в DOM.
  assert.match(dossier, /querySelector\('\[data-admin-editor\]'\)/);
  // Поля правки стоят в карточке, а не в доке.
  assert.match(dossier, /data-admin-field/);
  assert.match(dossier, /ПРАВКА АДМИНИСТРАТОРА/);
  assert.match(dossier, /adminSessionFor/);
  assert.doesNotMatch(dossier, /data-action="propose"/);
});

test('все пять полей редактируются в карточке системы и места', () => {
  const dossier = read('src/atlas/dossier-card.ts');
  for (const field of ['name', 'type', 'faction', 'description', 'source_url']) {
    assert.match(dossier, new RegExp(`data-admin-field="${field}"|adminFieldHtml\\('(?:systems|places)', '${field}'`), `поле ${field} редактируется`);
  }
  // Сессии хранятся по объекту и не теряют правки при переключении.
  assert.match(dossier, /adminSessions = new Map/);
  assert.match(dossier, /createPropertySession/);
  assert.match(dossier, /editProperty/);
  assert.match(dossier, /undoProperty/);
  assert.match(dossier, /redoProperty/);
});

test('отправка из карточки идёт через тот же шлюз, что и раньше из дока', () => {
  const dossier = read('src/atlas/dossier-card.ts');
  assert.match(dossier, /preparePropertyPacket/);
  assert.match(dossier, /preparePropertySubmission/);
  assert.match(dossier, /submitPropertyPacket/);
  assert.match(dossier, /Посмотреть будущую заявку/);
  assert.match(dossier, /Подготовить текст на сервере/);
  assert.match(dossier, /Отправить заявку в GitHub/);
  assert.match(dossier, /Скачать локальный черновик/);
  assert.match(dossier, /restorePropertyDraft/);
});

test('перерисовка карточки не теряет недопечатанное поле', () => {
  const dossier = read('src/atlas/dossier-card.ts');
  assert.match(dossier, /data-admin-field/);
  assert.match(dossier, /setSelectionRange/);
  assert.match(dossier, /restored\.focus\(\)/);
});

test('стили правки есть в общей карточке, а не в доке редактора', () => {
  const styles = read('site/shared/styles.css');
  assert.match(styles, /\.detail-edit-field/);
  assert.match(styles, /\.detail-edit-grid/);
  assert.match(styles, /\.detail-edit-preview/);
  const adminCss = read('site/sector/admin-edit/admin-edit.css');
  assert.doesNotMatch(adminCss, /admin-editor-point-properties/);
  assert.doesNotMatch(adminCss, /admin-editor-point-preview/);
});

test('фракция предлагает справочник и допускает новое имя без изменения справочника', () => {
  const names = new Set(['—', 'Доминион Терран', 'Имя "<опасное>']);
  const html = factionFieldHtml('Новая "<фракция>', names);
  assert.match(html, /data-admin-field="faction" list="detail-faction-options"/);
  assert.match(html, /value="Доминион Терран"/);
  assert.match(html, /value="Имя &quot;&lt;опасное&gt;"/);
  assert.match(html, /value="Новая &quot;&lt;фракция&gt;"/);
  assert.doesNotMatch(html, /<option value="—"/);
  assert.match(html, /подготовьте отдельный CSV/);
  assert.equal(names.size, 3);
});

test('новая фракция проходит историю и локальный черновик с предупреждением', () => {
  const fields = Object.fromEntries(['name', 'type', 'faction', 'description', 'source_url']
    .map((field) => [field, { raw: field === 'name' ? 'Корхал' : '', effective: field === 'name' ? 'Корхал' : '' }]));
  const initial = createPropertySession([{ dataset: 'systems', recordId: '1', fields }]);
  const edited = editProperty(initial, 'systems', '1', 'faction', 'Новая фракция');
  assert.equal(undoProperty(edited).present[0].faction, '');
  assert.equal(redoProperty(undoProperty(edited)).present[0].faction, 'Новая фракция');
  const names = new Set(['Доминион Терран']);
  const { draft, problems } = preparePropertyDraft(edited, names);
  assert.ok(draft);
  assert.match(problems[0].message, /отсутствует в текущем справочнике/);
  assert.equal(restorePropertyDraft(draft, initial, names).session.present[0].faction, 'Новая фракция');
});
