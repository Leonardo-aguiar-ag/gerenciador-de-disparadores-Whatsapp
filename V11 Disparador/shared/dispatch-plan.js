import { normalizePhone } from './phone.js';
import { analyzeContactList } from './list-validation.js';

const MIN_PROCESSING_SECONDS = 4;
const MAX_PROCESSING_SECONDS = 25;

/**
 * Analisa a lista sem iniciar qualquer envio. A fila mantém a ordem de entrada;
 * números repetidos, inválidos e enviados recentemente nunca entram na fila.
 */
export function analyzeDispatch({
  contactsText,
  scripts = [],
  ignoreDuplicates = true,
  recentlySentPhones = [],
  requiredFields = [],
  defaultCountry = '55',
  warmupLimit = null,
  minDelay = 15,
  maxDelay = 30,
  pauseEvery = 0,
  pauseMinutes = 0
} = {}) {
  const validation = analyzeContactList(contactsText, { requiredFields, scripts, defaultCountry });
  const { contacts, invalidContacts, validContacts } = validation;
  const suppliedScripts = scripts.map(script => String(script ?? '').trim()).filter(Boolean);
  const validScripts = [...new Set(suppliedScripts)];
  const sentRecently = new Set([...recentlySentPhones].map(phone => normalizePhone(phone)).filter(Boolean));

  let duplicatesIgnored = 0;
  const seenPhones = new Set();
  const uniqueContacts = [];
  for (const contact of validContacts) {
    if (ignoreDuplicates && seenPhones.has(contact.phone)) {
      duplicatesIgnored += 1;
      continue;
    }
    seenPhones.add(contact.phone);
    uniqueContacts.push(contact);
  }

  const recentlySentContacts = uniqueContacts.filter(contact => sentRecently.has(contact.phone));
  const eligibleContacts = uniqueContacts.filter(contact => !sentRecently.has(contact.phone));
  const requestedLimit = warmupLimit == null ? null : Math.max(0, Math.floor(Number(warmupLimit) || 0));
  const willSendNow = requestedLimit == null ? eligibleContacts.length : Math.min(eligibleContacts.length, requestedLimit);
  const deferredByWarmup = eligibleContacts.length - willSendNow;
  const timing = estimateDispatchTime({
    messageCount: willSendNow,
    minDelay,
    maxDelay,
    pauseEvery,
    pauseMinutes
  });

  return {
    contacts,
    totalContacts: contacts.length,
    invalidContacts,
    validContacts,
    headerRows: validation.headerRows,
    duplicateContacts: validation.duplicateContacts,
    warningContacts: validation.warningContacts,
    validationCounts: validation.counts,
    scripts: validScripts,
    validScriptCount: validScripts.length,
    duplicateScriptsIgnored: suppliedScripts.length - validScripts.length,
    duplicatesIgnored,
    recentlySentContacts,
    eligibleContacts,
    queue: eligibleContacts,
    willSendNow,
    deferredByWarmup,
    timing
  };
}

/** Estimativa em faixa: considera o intervalo configurado e o tempo de processamento. */
export function estimateDispatchTime({
  messageCount = 0,
  minDelay = 15,
  maxDelay = 30,
  pauseEvery = 0,
  pauseMinutes = 0
} = {}) {
  const count = Math.max(0, Math.floor(Number(messageCount) || 0));
  const minimumDelay = Math.max(0, Number(minDelay) || 0);
  const maximumDelay = Math.max(minimumDelay, Number(maxDelay) || minimumDelay);
  const batchSize = Math.max(0, Math.floor(Number(pauseEvery) || 0));
  const batchPauseSeconds = Math.max(0, Number(pauseMinutes) || 0) * 60;
  const pauses = batchSize > 0 && count > 1 ? Math.floor((count - 1) / batchSize) : 0;
  const intervals = Math.max(0, count - 1);

  return {
    minSeconds: count * MIN_PROCESSING_SECONDS + intervals * minimumDelay + pauses * batchPauseSeconds,
    maxSeconds: count * MAX_PROCESSING_SECONDS + intervals * maximumDelay + pauses * batchPauseSeconds,
    batchPauses: pauses,
    includesWhatsAppLatency: false
  };
}

export function formatDuration(seconds) {
  const safeSeconds = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = String(Math.floor(safeSeconds / 3600)).padStart(2, '0');
  const minutes = String(Math.floor((safeSeconds % 3600) / 60)).padStart(2, '0');
  const remainder = String(safeSeconds % 60).padStart(2, '0');
  return `${hours}:${minutes}:${remainder}`;
}
