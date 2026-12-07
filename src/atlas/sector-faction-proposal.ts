/* Локальный кандидат справочника: не записывает данные и не публикует сайт. */

/** Строгий разбор для проверки структуры и дубликатов до добавления строки. */
function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let closedQuote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') { quoted = false; closedQuote = true; }
      else cell += ch;
    } else if (ch === '"' && cell === '' && !closedQuote) quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; closedQuote = false; }
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = ''; closedQuote = false;
    } else {
      if (closedQuote || ch === '"') throw new Error('Некорректные кавычки CSV.');
      cell += ch;
    }
  }
  if (quoted) throw new Error('Незакрытая кавычка CSV.');
  if (cell !== '' || row.length || closedQuote) { row.push(cell); rows.push(row); }
  return rows;
}

const key = (value: string): string => value.trim().normalize('NFC').toLocaleLowerCase('ru-RU');
const csvCell = (value: string): string => /[",\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;

/** Добавляет одну строку к полученному CSV, не меняя исходный текст. */
export function proposeFactionCsv(source: string, name: string, color: string): string {
  if (!name || name !== name.trim() || /[\u0000-\u001f\u007f]/.test(name) || /^[=+@-]/.test(name) ||
      ['—', 'none', 'без фракции'].includes(key(name))) {
    throw new Error('Укажите непустое название фракции без управляющих символов и служебных значений.');
  }
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error('Укажите цвет в формате #RRGGBB.');
  const rows = csvRows(source.replace(/^\uFEFF/, ''));
  const header = rows[0]?.map((item) => item.trim()) ?? [];
  if (new Set(header).size !== header.length || !['faction', 'color', 'short', 'order', 'source_url'].every((item) => header.includes(item))) {
    throw new Error('Неизвестный формат справочника фракций.');
  }
  const factionIndex = header.indexOf('faction');
  for (const row of rows.slice(1)) {
    if (row.every((item) => !item.trim())) continue;
    if (row.length !== header.length) throw new Error('Строка справочника не соответствует заголовку.');
    if (key(row[factionIndex] ?? '') === key(name)) throw new Error('Такая фракция уже есть в справочнике.');
  }
  const cells = header.map((column) => column === 'faction' ? name : column === 'color' ? color.toLowerCase() : '');
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const separator = source.endsWith('\n') || source.endsWith('\r') ? '' : newline;
  return source + separator + cells.map(csvCell).join(',') + newline;
}
