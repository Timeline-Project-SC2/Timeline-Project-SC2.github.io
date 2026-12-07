import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { proposeFactionCsv } from '../src/atlas/sector-faction-proposal.ts';

const source = readFileSync(new URL('../data/factions.csv', import.meta.url), 'utf8');

test('кандидат добавляет строку и сохраняет весь исходный CSV', () => {
  const candidate = proposeFactionCsv(source, 'Новая фракция', '#Aa00FF');
  assert.equal(candidate, source + 'Новая фракция,#aa00ff,,,\n');
  assert.equal(source.includes('Новая фракция'), false);
});

test('порядок колонок, BOM, кавычки и CRLF не теряются', () => {
  const original = '\ufeffcolor,faction,short,order,source_url,extra\r\n#010203,"Фракция, первая",,,слово,\r\n';
  const candidate = proposeFactionCsv(original, 'Фракция, "вторая"', '#abcdef');
  assert.equal(candidate, original + '#abcdef,"Фракция, ""вторая""",,,,\r\n');
  assert.throws(() => proposeFactionCsv(original, 'фракция, первая', '#abcdef'), /уже есть/);
});

test('безопасность: дубликаты, зарезервированные значения, плохой цвет и битая база отклоняются', () => {
  for (const name of ['Доминион Терран', 'доминион терран', '—', 'none', 'Без фракции', '', ' foo', '=1+1', '+2', '@a', '-x', 'a\nb']) {
    assert.throws(() => proposeFactionCsv(source, name, '#123456'), undefined, name);
  }
  for (const color of ['', 'red', '#123', '#abcdef00']) assert.throws(() => proposeFactionCsv(source, 'Новая', color), /цвет/i);
  assert.throws(() => proposeFactionCsv('faction,color\n', 'Новая', '#123456'), /формат/);
  assert.throws(() => proposeFactionCsv('faction,color,short,order,source_url\n"незакрыто', 'Новая', '#123456'), /кавычка/);
  assert.throws(() => proposeFactionCsv('faction,color,short,order,source_url\nfoo,#123456\n', 'Новая', '#123456'), /заголовку/);
});

test('интерфейс явно готовит скачиваемый кандидат, а не пишет справочник', () => {
  const dossier = readFileSync(new URL('../src/atlas/dossier-card.ts', import.meta.url), 'utf8');
  assert.match(dossier, /data-admin-action="faction-color"/);
  assert.match(dossier, /data-admin-action="faction-proposal"/);
  assert.match(dossier, /link\.download = 'factions-proposed\.csv'/);
  assert.match(dossier, /сверьте его с актуальным справочником/i);
});
