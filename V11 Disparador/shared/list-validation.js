import { isValidPhone, parseContactList } from './phone.js';

const PHONE_HEADERS = new Set(['telefone', 'phone', 'celular', 'mobile', 'whatsapp', 'numero', 'phonenumber', 'mobilenumber', 'whatsappnumber', 'numerotelefone', 'numerocelular', 'contactnumber']);
const SECONDARY_HEADERS = new Set(['nome', 'name', 'fullname', 'nomesobrenome', 'contato', 'contact', 'cliente', 'customer', 'email', 'emailaddress', 'observacao', 'observacoes', 'tag', 'tags', 'cidade', 'city', 'company', 'empresa']);
const PHONE_CHARACTERS = /^\+?[ \t]*[\d \t().-]+$/;

function normalizeLabel(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function isHeaderRow(contact, index) {
  if (index !== 0 || !PHONE_HEADERS.has(normalizeLabel(contact.rawPhone))) return false;
  const secondary = [contact.name, ...Object.values(contact.fields || {})].map(normalizeLabel);
  return secondary.length === 0 || secondary.some(value => SECONDARY_HEADERS.has(value)) || secondary.every(value => value === '');
}

function normalizeFieldKey(value) {
  const key = normalizeLabel(String(value ?? '').replace(/^\[|\]$/g, ''));
  if (['nome', 'name', 'contato', 'contact'].includes(key)) return 'name';
  if (['telefone', 'phone', 'celular', 'mobile', 'whatsapp', 'numero'].includes(key)) return 'phone';
  const field = key.match(/^(?:campo|field)(\d+)$/);
  return field ? `campo_${field[1]}` : key;
}

function getFieldValue(contact, key) {
  if (key === 'phone') return contact.phone;
  if (key === 'name') return contact.name;
  return contact.fields?.[key];
}

function toRequiredFieldList(requiredFields) {
  const fields = Array.isArray(requiredFields)
    ? requiredFields
    : String(requiredFields ?? '').split(/[;,\n]/);
  return [...new Set(fields.map(normalizeFieldKey).filter(Boolean).filter(key => key !== 'phone'))];
}

function extractTemplateFields(scripts) {
  const fields = new Set();
  for (const script of scripts || []) {
    for (const match of String(script ?? '').matchAll(/\[([A-Z0-9_]+)\]/gi)) {
      const key = normalizeFieldKey(match[1]);
      if (key && key !== 'phone') fields.add(key);
    }
  }
  return [...fields];
}

function addIssue(contact, severity, code, message) {
  const target = severity === 'error' ? contact.errors : contact.warnings;
  if (!target.some(issue => issue.code === code && issue.message === message)) target.push({ severity, code, message });
}

/**
 * Valida registros sem iniciar envios. Linhas totalmente vazias são ignoradas pelo parser;
 * recordNumber identifica o registro não vazio, inclusive quando uma célula CSV contém quebras.
 */
export function analyzeContactList(contactsText, { requiredFields = [], scripts = [], defaultCountry = '55' } = {}) {
  const parsed = parseContactList(contactsText, defaultCountry);
  const required = toRequiredFieldList(requiredFields);
  const templateFields = extractTemplateFields(scripts);
  const seenPhones = new Map();
  const rows = parsed.map((source, index) => ({
    ...source,
    recordNumber: index + 1,
    isHeader: false,
    duplicateOf: null,
    errors: [],
    warnings: []
  }));

  rows.forEach((contact, index) => {
    if (isHeaderRow(contact, index)) {
      contact.isHeader = true;
      contact.valid = false;
      contact.errors = [];
      contact.status = 'HEADER';
      return;
    }

    const rawPhone = String(contact.rawPhone ?? '').trim();
    if (!rawPhone) {
      addIssue(contact, 'error', 'phone_missing', 'Telefone vazio.');
    } else if (!PHONE_CHARACTERS.test(rawPhone)) {
      addIssue(contact, 'error', 'phone_characters', 'Telefone contém letras, ramal ou símbolos não aceitos; revise o valor original.');
    } else if (!isValidPhone(rawPhone, defaultCountry)) {
      addIssue(contact, 'error', 'phone_format', 'Telefone fora do formato estrutural aceito. Confira país, DDD e quantidade de dígitos.');
    } else if (/[^\d]/.test(rawPhone)) {
      addIssue(contact, 'warning', 'phone_normalized', `Formatação será normalizada para ${contact.phone}.`);
    }

    for (const key of required) {
      const value = getFieldValue(contact, key);
      if (value == null || String(value).trim() === '') {
        const label = key === 'name' ? 'nome' : key.replace(/^campo_/, 'campo ');
        addIssue(contact, 'error', 'required_field_missing', `Campo obrigatório vazio: ${label}.`);
      }
    }

    if (contact.valid && contact.phone) {
      const firstRecord = seenPhones.get(contact.phone);
      if (firstRecord) {
        contact.duplicateOf = firstRecord;
        addIssue(contact, 'warning', 'duplicate_phone', `Número duplicado do registro ${firstRecord} após normalização (${contact.phone}).`);
      } else {
        seenPhones.set(contact.phone, contact.recordNumber);
      }
    }

    for (const field of templateFields) {
      const value = getFieldValue(contact, field);
      if (value == null || String(value).trim() === '') {
        const label = field === 'name' ? '[NOME]' : field === 'phone' ? '[TELEFONE]' : `[${field.toUpperCase()}]`;
        addIssue(contact, 'warning', 'template_field_missing', `O script usa ${label}, mas o campo está vazio ou não foi importado.`);
      }
    }

    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(contact.name || '')) {
      addIssue(contact, 'warning', 'name_control_character', 'O nome contém caracteres de controle; revise a célula importada.');
    }

    contact.valid = contact.errors.length === 0;
    contact.status = contact.valid ? (contact.warnings.length ? 'AVISO' : 'OK') : 'ERRO';
  });

  const headerRows = rows.filter(row => row.isHeader);
  const contacts = rows.filter(row => !row.isHeader);
  const validContacts = contacts.filter(row => row.valid);
  const invalidContacts = contacts.filter(row => !row.valid);
  const duplicateContacts = contacts.filter(row => row.duplicateOf != null);
  const warningContacts = contacts.filter(row => row.warnings.length > 0);
  return {
    rows,
    contacts,
    headerRows,
    validContacts,
    invalidContacts,
    duplicateContacts,
    warningContacts,
    requiredFields: required,
    counts: {
      records: contacts.length,
      valid: validContacts.length,
      invalid: invalidContacts.length,
      headers: headerRows.length,
      duplicates: duplicateContacts.length,
      warnings: warningContacts.length
    }
  };
}
