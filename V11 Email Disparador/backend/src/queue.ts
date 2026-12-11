import { randomUUID } from 'node:crypto';
import nodemailer from 'nodemailer';
import type { DatabaseSync } from 'node:sqlite';
import { log, makeId, now, notify, reconcileProviderStatus } from './db.js';

type QueueRow = {
  id: string;
  campaign_id: string | null;
  contact_id: string | null;
  to_email: string;
  body: string;
  mode: string;
  state: string;
  attempts: number;
  max_attempts: number;
  lease_token: string | null;
  event_id: string | null;
};

type QueueResult = {
  processed: number;
  accepted: number;
  sent: number;
  failed: number;
  blocked: number;
  cancelled: number;
  simulated: number;
  uncertain: number;
  retried: number;
  queueState?: string;
};

const LEASE_MS = 60_000;
const MAX_MESSAGES_PER_RUN = 100;
const activeRuns = new WeakMap<DatabaseSync, Promise<QueueResult>>();

function transaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (cause) {
    db.exec('ROLLBACK');
    throw cause;
  }
}

export function recoverExpiredMessages(db: DatabaseSync, currentTime = now()) {
  return transaction(db, () => {
    const beforeSend = db.prepare(`UPDATE messages
      SET state='pending', lease_owner=NULL, lease_token=NULL, lease_expires_at=NULL, locked_at=NULL,
          error='Lease expirado antes do envio; recuperado com segurança.', updated_at=?
      WHERE state='processing' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?`).run(currentTime, currentTime);
    const afterSendStarted = db.prepare(`UPDATE messages
      SET state='uncertain', lease_owner=NULL, lease_token=NULL, lease_expires_at=NULL, locked_at=NULL,
          error='Lease expirado após o início do envio; confirme no provedor antes de reenviar.', updated_at=?
      WHERE state='sending' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?`).run(currentTime, currentTime);
    return { recovered: Number(beforeSend.changes), uncertain: Number(afterSendStarted.changes) };
  });
}

function finishCampaignIfReady(db: DatabaseSync, campaignId: string | null) {
  if (!campaignId) return;
  const counts = db.prepare(`SELECT
    SUM(CASE WHEN state IN ('pending','processing','sending') THEN 1 ELSE 0 END) AS active,
    SUM(CASE WHEN state='uncertain' THEN 1 ELSE 0 END) AS uncertain,
    SUM(CASE WHEN state IN ('failed','blocked','cancelled') THEN 1 ELSE 0 END) AS issues,
    SUM(CASE WHEN state='simulated' THEN 1 ELSE 0 END) AS simulated,
    MAX(created_at) AS latest
    FROM messages WHERE campaign_id=?`).get(campaignId) as { active: number; uncertain: number; issues: number; simulated: number; latest: string | null };
  if (!counts || Number(counts.active || 0) > 0) return;
  const campaign = db.prepare('SELECT status FROM campaigns WHERE id=?').get(campaignId) as { status: string } | undefined;
  if (!campaign || ['completed','completed_with_issues','needs_review','simulated'].includes(campaign.status)) return;
  if (Number(counts.uncertain || 0) > 0) {
    db.prepare("UPDATE campaigns SET status='needs_review', updated_at=? WHERE id=?").run(now(), campaignId);
    notify(db, 'campaign', 'Campanha precisa de revisão', 'Há mensagens com resultado de envio incerto. Confira o provedor antes de tentar novamente.', `campaign.uncertain:${campaignId}:${counts.latest || ''}`);
    return;
  }
  const simulated = Number(counts.simulated || 0) > 0;
  const hasIssues = Number(counts.issues || 0) > 0;
  const status = simulated ? 'simulated' : hasIssues ? 'completed_with_issues' : 'completed';
  db.prepare('UPDATE campaigns SET status=?, updated_at=? WHERE id=?').run(status, now(), campaignId);
  notify(db, 'campaign', hasIssues ? 'Campanha concluída com ocorrências' : simulated ? 'Simulação concluída' : 'Campanha concluída',
    hasIssues ? 'A fila terminou, mas existem falhas, bloqueios ou cancelamentos para revisar.' : simulated ? 'A fila foi simulada; nenhuma mensagem real foi enviada.' : 'Todas as mensagens da fila chegaram a um estado final.',
    `campaign.completed:${campaignId}:${counts.latest || ''}`);
}

function claimNext(db: DatabaseSync, owner: string) {
  const currentTime = now();
  return transaction(db, () => {
    db.prepare(`UPDATE messages SET state='pending', lease_owner=NULL, lease_token=NULL, lease_expires_at=NULL,
      locked_at=NULL, error='Lease expirado antes do envio; recuperado com segurança.', updated_at=?
      WHERE state='processing' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?`).run(currentTime, currentTime);
    db.prepare(`UPDATE messages SET state='uncertain', lease_owner=NULL, lease_token=NULL, lease_expires_at=NULL,
      locked_at=NULL, error='Lease expirado após o início do envio; confirme no provedor antes de reenviar.', updated_at=?
      WHERE state='sending' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?`).run(currentTime, currentTime);

    const inFlight = db.prepare("SELECT id FROM messages WHERE state IN ('processing','sending') LIMIT 1").get();
    if (inFlight) return { item: null as QueueRow | null, blockedCampaignId: null as string | null, waiting: true };

    const item = db.prepare(`SELECT * FROM messages WHERE state='pending'
      AND (next_attempt_at IS NULL OR next_attempt_at<=?) ORDER BY created_at, id LIMIT 1`).get(currentTime) as QueueRow | undefined;
    if (!item) return { item: null as QueueRow | null, blockedCampaignId: null as string | null, waiting: false };

    const optOut = db.prepare('SELECT 1 FROM opt_outs WHERE email=?').get(item.to_email);
    if (optOut) {
      db.prepare("UPDATE messages SET state='blocked', error='Contato em opt-out', updated_at=?, next_attempt_at=NULL WHERE id=? AND state='pending'").run(currentTime, item.id);
      log(db, 'warn', 'message.blocked', { messageId: item.id, campaignId: item.campaign_id, reason: 'opt_out' });
      return { item: null as QueueRow | null, blockedCampaignId: item.campaign_id, waiting: false };
    }

    const token = randomUUID();
    const expiry = new Date(Date.now() + LEASE_MS).toISOString();
    const result = db.prepare(`UPDATE messages SET state='processing', lease_owner=?, lease_token=?, lease_expires_at=?,
      locked_at=?, updated_at=? WHERE id=? AND state='pending'`).run(owner, token, expiry, currentTime, currentTime, item.id);
    if (Number(result.changes) !== 1) return { item: null as QueueRow | null, blockedCampaignId: null as string | null, waiting: true };
    const claimed = db.prepare('SELECT * FROM messages WHERE id=? AND state=\'processing\' AND lease_token=?').get(item.id, token) as QueueRow | undefined;
    return { item: claimed || null, blockedCampaignId: null as string | null, waiting: false };
  });
}

function updateByLease(db: DatabaseSync, item: QueueRow, state: string, values: { error?: string | null; providerMessageId?: string | null; retryAt?: string | null }) {
  const currentTime = now();
  const result = db.prepare(`UPDATE messages SET state=?, error=?, provider_message_id=COALESCE(?, provider_message_id), next_attempt_at=?,
    accepted_at=CASE WHEN ?='accepted' THEN COALESCE(accepted_at, ?) ELSE accepted_at END,
    lease_owner=NULL, lease_token=NULL, lease_expires_at=NULL, locked_at=NULL, updated_at=?
    WHERE id=? AND state='sending' AND lease_token=?`).run(
      state, values.error ?? null, values.providerMessageId ?? null, values.retryAt ?? null, state, currentTime, currentTime, item.id, item.lease_token
  );
  if (Number(result.changes) !== 1) return false;
  if (state === 'accepted' && values.providerMessageId) {
    reconcileProviderStatus(db, values.providerMessageId, 'Falha informada pelo webhook antes da confirmação HTTP da mensagem.');
  }
  return true;
}

function retryTime(retryAfter: string | null, attempts: number) {
  const fallback = Math.min(15 * 60_000, 1000 * (2 ** Math.max(1, attempts)));
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const parsed = Number.isFinite(seconds) && retryAfter.trim() !== '' ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(parsed) && parsed > 0) return new Date(Date.now() + Math.max(fallback, parsed)).toISOString();
  }
  return new Date(Date.now() + fallback).toISOString();
}

async function processQueueImpl(db: DatabaseSync, modeFilter: string | undefined, canRun: () => boolean): Promise<QueueResult> {
  const result: QueueResult = { processed: 0, accepted: 0, sent: 0, failed: 0, blocked: 0, cancelled: 0, simulated: 0, uncertain: 0, retried: 0 };
  const owner = randomUUID();
  for (let count = 0; count < MAX_MESSAGES_PER_RUN && canRun(); ) {
    const claim = claimNext(db, owner);
    if (claim.blockedCampaignId) {
      result.blocked++;
      result.processed++;
      count++;
      finishCampaignIfReady(db, claim.blockedCampaignId);
      continue;
    }
    if (!claim.item) break;
    const item = claim.item;
    const provider = process.env.EMAIL_PROVIDER || 'resend';
    const configured = provider === 'gmail' ? Boolean(process.env.EMAIL_SMTP_USER && process.env.EMAIL_SMTP_PASS) : Boolean(process.env.EMAIL_PROVIDER_API_KEY);
    const simulation = modeFilter === 'simulation' || item.mode === 'simulation' || !configured;
    if (simulation) {
      const simClaim = db.prepare(`UPDATE messages SET state='simulated', error='simulation: nenhum envio real foi feito', next_attempt_at=NULL,
        lease_owner=NULL, lease_token=NULL, lease_expires_at=NULL, locked_at=NULL, updated_at=?
        WHERE id=? AND state='processing' AND lease_token=?`).run(now(), item.id, item.lease_token);
      if (Number(simClaim.changes) === 1) {
        result.simulated++;
        result.processed++;
        count++;
      }
      finishCampaignIfReady(db, item.campaign_id);
      continue;
    }

    const sendStartedAt = now();
    const sending = db.prepare(`UPDATE messages SET state='sending', attempts=attempts+1, send_started_at=?,
      lease_expires_at=?, updated_at=? WHERE id=? AND state='processing' AND lease_token=?`).run(
        sendStartedAt, new Date(Date.now() + LEASE_MS).toISOString(), sendStartedAt, item.id, item.lease_token
      );
    if (Number(sending.changes) !== 1) continue;
    item.attempts = Number(item.attempts || 0) + 1;
    let finalState: 'accepted' | 'failed' | 'uncertain' | 'pending' = 'uncertain';
    let providerMessageId: string | null = null;
    let retryAt: string | null = null;
    let failure = 'Resultado da solicitação não pôde ser confirmado.';
    try {
      const sender = process.env.EMAIL_FROM;
      if (!sender) throw new Error('Remetente não configurado.');
      const lines = String(item.body || '').split(/\r?\n/);
      const subject = process.env.EMAIL_SUBJECT || lines.shift()?.slice(0, 180) || 'Mensagem';
      const textBody = lines.join('\n') || String(item.body || '');
      const html = textBody.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
      if (provider === 'gmail') {
        const transport = nodemailer.createTransport({ host: process.env.EMAIL_SMTP_HOST || 'smtp.gmail.com', port: Number(process.env.EMAIL_SMTP_PORT || 465), secure: true, auth: { user: process.env.EMAIL_SMTP_USER, pass: process.env.EMAIL_SMTP_PASS }, connectionTimeout: 30_000, greetingTimeout: 30_000, socketTimeout: 30_000 });
        const sent = await transport.sendMail({ from: sender, to: item.to_email, subject, text: textBody, html });
        providerMessageId = sent.messageId || null;
        finalState = providerMessageId ? 'accepted' : 'uncertain';
        failure = providerMessageId ? '' : 'Gmail aceitou a conexão, mas não retornou identificador da mensagem.';
        transport.close();
      } else {
        const apiUrl = process.env.EMAIL_API_URL || 'https://api.resend.com/emails';
        const response = await fetch(apiUrl, { method: 'POST', headers: { authorization: `Bearer ${process.env.EMAIL_PROVIDER_API_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ from: sender, to: [item.to_email], subject, text: textBody, html }), signal: AbortSignal.timeout(30_000) });
        const raw = await response.text();
        let payload: { id?: string; name?: string; error?: { message?: string; code?: number | string }; message?: string } = {};
        try { payload = JSON.parse(raw) as typeof payload; } catch { /* Resposta não reconhecida é ambígua após POST. */ }
        if (!response.ok) {
          const providerReason = payload.error?.message || payload.message || payload.name;
          failure = `Email API ${response.status}${payload.error?.code ? ` · código ${payload.error.code}` : ''}${providerReason ? ` · ${providerReason}` : ''}`;
          if (response.status === 429 && item.attempts < item.max_attempts) { finalState = 'pending'; retryAt = retryTime(response.headers.get('retry-after'), item.attempts); failure += ' · retry agendado conforme Retry-After/backoff'; }
          else if (response.status === 408) { finalState = 'uncertain'; failure += ' · resultado ambíguo; confirme no provedor antes de reenviar'; }
          else finalState = response.status >= 400 && response.status < 500 ? 'failed' : 'uncertain';
        } else if (payload.id) { providerMessageId = payload.id; finalState = 'accepted'; failure = ''; }
        else failure = 'Resposta HTTP positiva sem identificador do e-mail; confirme no provedor antes de reenviar.';
      }
    } catch (cause) {
      failure = cause instanceof Error ? cause.message.slice(0, 500) : 'Falha de rede sem confirmação de resultado.';
      finalState = 'uncertain';
    }

    const saved = updateByLease(db, item, finalState, { error: failure || null, providerMessageId, retryAt });
    if (saved) {
      result.processed++;
      count++;
      if (finalState === 'accepted') { result.accepted++; result.sent++; }
      else if (finalState === 'failed') {
        result.failed++;
        notify(db, 'failure', 'Falha no envio pela Email API', 'Uma mensagem foi rejeitada pela API. Revise a falha antes de tentar novamente.', `message.failed:${item.id}:${item.attempts}`);
      } else if (finalState === 'pending') {
        result.retried++;
        log(db, 'warn', 'message.retry_scheduled', { messageId: item.id, campaignId: item.campaign_id, attempts: item.attempts, nextAttemptAt: retryAt });
      } else {
        result.uncertain++;
        notify(db, 'uncertain', 'Envio com resultado incerto', 'A chamada foi iniciada, mas não houve confirmação. Verifique o status do provedor antes de reenviar.', `message.uncertain:${item.id}:${item.attempts}`);
      }
      log(db, finalState === 'accepted' ? 'info' : 'error', `message.${finalState}`, { messageId: item.id, campaignId: item.campaign_id, providerMessageId, attempts: item.attempts, error: failure || undefined });
    }
    finishCampaignIfReady(db, item.campaign_id);
  }
  log(db, 'info', 'queue.processed', result);
  return result;
}

export function processQueue(db: DatabaseSync, modeFilter?: string, canRun: () => boolean = () => true) {
  const active = activeRuns.get(db);
  if (active) return active;
  const current = processQueueImpl(db, modeFilter, canRun).finally(() => activeRuns.delete(db));
  activeRuns.set(db, current);
  return current;
}
