const PHONE_HEADERS = new Set(['telefone', 'phone', 'celular', 'mobile', 'whatsapp', 'numero', 'phonenumber', 'mobilenumber', 'whatsappnumber', 'numerotelefone', 'numerocelular', 'contactnumber']);
const NAME_HEADERS = new Set(['nome', 'name', 'fullname', 'nomesobrenome', 'contato', 'contact', 'cliente', 'customer']);

export function normalizePhone(value, defaultCountry = '55') {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (defaultCountry && digits.startsWith(defaultCountry) && digits.length >= 12 && digits.length <= 15) return digits;
  if (digits.startsWith('0') && (digits.length === 11 || digits.length === 12)) digits = digits.slice(1);
  if (digits.length >= 10 && digits.length <= 11 && defaultCountry) digits = defaultCountry + digits;
  return digits;
}

export function isValidPhone(value, defaultCountry = '55') {
  const raw = String(value ?? '').trim();
  if (!raw || !/^\+?[ \t]*[\d \t().-]+$/.test(raw)) return false;
  const digits = normalizePhone(raw, defaultCountry);
  const rawDigits = raw.replace(/\D/g, '').replace(/^00/, '');
  return /^\d{12,15}$/.test(digits) && digits[0] !== '0' && !/^(\d)\1+$/.test(rawDigits);
}

function detectDelimiter(text) {
  const counts = new Map([[';', 0], [',', 0], ['\t', 0]]);
  let quoted = false;
  let records = 0;
  for (let i = 0; i < text.length && records < 5; i++) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') { i++; continue; }
      quoted = !quoted;
    } else if (!quoted && counts.has(char)) {
      counts.set(char, counts.get(char) + 1);
    } else if (!quoted && (char === '\n' || char === '\r')) {
      if (char === '\r' && text[i + 1] === '\n') i++;
      records++;
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

export function parseDelimitedRows(input) {
  const text = String(input ?? '').replace(/^\uFEFF/, '');
  if (!text) return [];
  const delimiter = detectDelimiter(text);
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const finishCell = () => { row.push(cell.trim()); cell = ''; };
  const finishRow = () => {
    finishCell();
    if (row.some(value => value !== '')) rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"' && (quoted || cell.trim() === '')) {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
      continue;
    }
    if (!quoted && char === delimiter) { finishCell(); continue; }
    if (!quoted && (char === '\n' || char === '\r')) {
      finishRow();
      if (char === '\r' && text[i + 1] === '\n') i++;
      continue;
    }
    cell += char;
  }
  if (quoted) throw new SyntaxError('CSV inválido: existe um campo com aspas sem fechamento.');
  if (cell !== '' || row.length) finishRow();
  return rows;
}

function normalizeHeader(value) {
  return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function headerMapFor(row) {
  const labels = row.map(normalizeHeader);
  const phoneIndex = labels.findIndex(label => PHONE_HEADERS.has(label));
  if (phoneIndex < 0) return null;
  const nameIndex = labels.findIndex((label, index) => index !== phoneIndex && NAME_HEADERS.has(label));
  return { labels, phoneIndex, nameIndex };
}

function contactFromParts(parts, defaultCountry = '55', headerMap = null) {
  const rawPhone = String(parts[headerMap?.phoneIndex ?? 0] ?? '').trim();
  const phone = normalizePhone(rawPhone, defaultCountry);
  const nameIndex = headerMap ? headerMap.nameIndex : 1;
  const name = nameIndex >= 0 ? String(parts[nameIndex] ?? '').trim() : '';
  const fields = {};
  for (let index = 0; index < parts.length; index++) {
    if (index === (headerMap?.phoneIndex ?? 0) || index === nameIndex) continue;
    const header = headerMap?.labels[index] || '';
    const fieldKey = header
      ? (header.match(/^(?:campo|field)(\d+)$/)?.[1] ? `campo_${header.match(/^(?:campo|field)(\d+)$/)[1]}` : header)
      : `campo_${index - 1}`;
    if (fieldKey) fields[fieldKey] = String(parts[index] ?? '').trim();
  }
  return { phone, rawPhone, name, fields, valid: isValidPhone(rawPhone, defaultCountry) };
}

export function parseContactLine(line, defaultCountry = '55') {
  return contactFromParts(parseDelimitedRows(String(line ?? ''))[0] || [], defaultCountry);
}

export function parseContactList(text, defaultCountry = '55') {
  const records = parseDelimitedRows(text);
  const headerMap = records.length ? headerMapFor(records[0]) : null;
  return records.map(row => contactFromParts(row, defaultCountry, headerMap));
}

export function interpolate(template, contact = {}) {
  return String(template ?? '').replace(/\[([A-Z0-9_]+)\]/gi, (_, key) => {
    const normalized = key.toLowerCase();
    if (normalized === 'nome') return contact.name || '';
    if (normalized === 'telefone' || normalized === 'phone') return contact.phone || '';
    return contact.fields?.[normalized] ?? contact.fields?.[key] ?? '';
  });
}

export function processSpintax(text) {
  return String(text ?? '').replace(/\{([^{}]+)\}/g, (_, options) => {
    const values = options.split('|');
    return values[Math.floor(Math.random() * values.length)] || '';
  });
}
