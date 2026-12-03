/**
 * Mail-Service (Runde 8): ein Einstieg für alle Mails aus mEXP.
 *
 * - Versand nur, wenn konfiguriert (AZURE_* + MAIL_SENDER) UND vom Admin eingeschaltet.
 * - Jede Mail wird protokolliert (gesendet / nicht gesendet + Grund / Fehler).
 * - Nur Empfänger aus erlaubten Domains (MAIL_ALLOWED_DOMAINS, Standard mindsquare.de).
 * - queueMail() wirft nie und wartet nicht: die eigentliche Aktion (Anmeldung, Anfrage …)
 *   darf durch den Mailversand nicht scheitern oder langsamer werden.
 *
 * Konfiguration wird bei jedem Aufruf aus process.env gelesen (keine Neustarts für Tests nötig).
 */
import { randomUUID } from "node:crypto";
import { rootLogger } from "@mexp/shared";
import { persistentMap } from "../dev-persistence.js";
import { GraphMailer, type MailAttachment, type Mailer } from "./graph-mailer.js";

const log = rootLogger.child({ module: "mail" });

export type MailKind =
  | "test"
  | "request_received"
  | "registration_confirmed"
  | "registration_waitlisted"
  | "registration_declined"
  | "registration_withdrawn"
  | "waitlist_promoted"
  | "event_message";

export type MailStatus =
  | "queued"
  | "sent"
  | "failed"
  | "disabled"
  | "not_configured"
  | "no_recipients";

export interface MailLogEntry {
  id: string;
  kind: MailKind;
  eventId: string | null;
  to: string[];
  subject: string;
  status: MailStatus;
  error: string | null;
  triggeredBy: string | null;
  createdAt: string;
  sentAt: string | null;
}

export interface MailSettings {
  enabled: boolean;
  updatedBy: string;
  updatedAt: string;
}

export const mailSettingsStore = persistentMap<MailSettings>("mail-settings");
export const mailLogStore = persistentMap<MailLogEntry>("mail-log");

const MAX_LOG_ENTRIES = 2000;

export function mailConfig() {
  const e = process.env;
  const sender = e.MAIL_SENDER?.trim() ?? "";
  const configured = Boolean(
    e.AZURE_TENANT_ID && e.AZURE_CLIENT_ID && e.AZURE_CLIENT_SECRET && sender,
  );
  const allowedDomains = (e.MAIL_ALLOWED_DOMAINS ?? "mindsquare.de")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  const publicUrl = (e.MEXP_PUBLIC_URL ?? "").replace(/\/+$/, "");
  return { configured, sender, allowedDomains, publicUrl };
}

let testMailer: Mailer | null = null;
/** Nur für Tests: Mailer ersetzen (gilt dann als „konfiguriert“). */
export function setMailerForTests(m: Mailer | null): void {
  testMailer = m;
}

let cachedMailer: { key: string; mailer: Mailer } | null = null;
function currentMailer(): Mailer | null {
  if (testMailer) return testMailer;
  const cfg = mailConfig();
  if (!cfg.configured) return null;
  const e = process.env;
  const key = `${e.AZURE_TENANT_ID}|${e.AZURE_CLIENT_ID}|${cfg.sender}`;
  if (cachedMailer?.key !== key) {
    cachedMailer = {
      key,
      mailer: new GraphMailer(
        e.AZURE_TENANT_ID ?? "",
        e.AZURE_CLIENT_ID ?? "",
        e.AZURE_CLIENT_SECRET ?? "",
        cfg.sender,
      ),
    };
  }
  return cachedMailer.mailer;
}

export function isMailEnabled(): boolean {
  return mailSettingsStore.get("default")?.enabled === true;
}

export function setMailEnabled(enabled: boolean, actorId: string): MailSettings {
  const settings = { enabled, updatedBy: actorId, updatedAt: new Date().toISOString() };
  mailSettingsStore.set("default", settings);
  return settings;
}

export function mailStatus() {
  const cfg = mailConfig();
  return {
    configured: cfg.configured || testMailer !== null,
    enabled: isMailEnabled(),
    sender: cfg.sender || null,
    allowedDomains: cfg.allowedDomains,
    publicUrl: cfg.publicUrl || null,
    updatedAt: mailSettingsStore.get("default")?.updatedAt ?? null,
  };
}

/** Bereinigt Empfänger: kleingeschrieben, ohne Dubletten, nur erlaubte Domains. */
export function filterRecipients(to: string[]): string[] {
  const { allowedDomains } = mailConfig();
  const seen = new Set<string>();
  for (const raw of to) {
    const addr = raw.trim().toLowerCase();
    const domain = addr.split("@")[1];
    if (!domain || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) continue;
    if (!allowedDomains.includes(domain)) continue;
    seen.add(addr);
  }
  return [...seen];
}

export interface QueueMailInput {
  kind: MailKind;
  to: string[];
  subject: string;
  html: string;
  attachments?: MailAttachment[];
  eventId?: string | null;
  triggeredBy?: string | null;
  /** Testmail: auch senden, wenn der Versand ausgeschaltet ist (Konfiguration nötig) */
  force?: boolean;
}

function saveLog(entry: MailLogEntry) {
  mailLogStore.set(entry.id, entry);
  if (mailLogStore.size > MAX_LOG_ENTRIES) {
    const oldest = [...mailLogStore.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, mailLogStore.size - MAX_LOG_ENTRIES);
    for (const o of oldest) mailLogStore.delete(o.id);
  }
}

/** Mail protokollieren und (falls möglich) im Hintergrund senden. Wirft nie. */
export function queueMail(input: QueueMailInput): MailLogEntry {
  const recipients = filterRecipients(input.to);
  const mailer = currentMailer();
  const status: MailStatus =
    recipients.length === 0
      ? "no_recipients"
      : !mailer
        ? "not_configured"
        : !input.force && !isMailEnabled()
          ? "disabled"
          : "queued";
  const entry: MailLogEntry = {
    id: randomUUID(),
    kind: input.kind,
    eventId: input.eventId ?? null,
    to: recipients.length ? recipients : input.to.slice(0, 20),
    subject: input.subject,
    status,
    error: null,
    triggeredBy: input.triggeredBy ?? null,
    createdAt: new Date().toISOString(),
    sentAt: null,
  };
  saveLog(entry);
  if (status !== "queued" || !mailer) return entry;

  mailer
    .send({
      to: recipients,
      subject: input.subject,
      html: input.html,
      ...(input.attachments ? { attachments: input.attachments } : {}),
    })
    .then(() => {
      saveLog({ ...entry, status: "sent", sentAt: new Date().toISOString() });
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      log.warn({ kind: input.kind, err: message }, "mail failed");
      saveLog({ ...entry, status: "failed", error: message.slice(0, 500) });
    });
  return entry;
}

export function listMailLog(filter: { eventId?: string; limit?: number } = {}): MailLogEntry[] {
  return [...mailLogStore.values()]
    .filter((e) => !filter.eventId || e.eventId === filter.eventId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, filter.limit ?? 200);
}
