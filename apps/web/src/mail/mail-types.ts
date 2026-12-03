// Runde 8: Mailversand aus mEXP (API: /admin/mail, /events/:id/mails)

export type MailStatus =
  | "queued"
  | "sent"
  | "failed"
  | "disabled"
  | "not_configured"
  | "no_recipients";

export interface MailLogDto {
  id: string;
  kind: string;
  eventId: string | null;
  to: string[];
  subject: string;
  status: MailStatus;
  error: string | null;
  triggeredBy: string | null;
  createdAt: string;
  sentAt: string | null;
}

export interface MailStatusDto {
  configured: boolean;
  enabled: boolean;
  sender: string | null;
  allowedDomains: string[];
  publicUrl: string | null;
  updatedAt: string | null;
}

/** Werden Mails gerade wirklich verschickt? */
export function mailsActive(s: MailStatusDto | undefined): boolean {
  return Boolean(s?.configured && s.enabled);
}
