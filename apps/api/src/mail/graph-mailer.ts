/**
 * Mailversand über Microsoft Graph (Runde 8): App-only (Client-Credentials) mit der
 * Anwendungsberechtigung `Mail.Send`; gesendet wird aus einem festen Postfach
 * (MAIL_SENDER). Die Mail liegt danach in dessen Ordner „Gesendete Elemente“.
 * Einrichtung durch die IT: docs/mail-integration.md.
 */

export interface MailAttachment {
  name: string;
  contentType: string;
  /** Inhalt als Text (z. B. .ics); wird hier base64-kodiert */
  content: string;
}

export interface MailMessage {
  to: string[];
  subject: string;
  html: string;
  attachments?: MailAttachment[];
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

type FetchLike = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class GraphMailer implements Mailer {
  private token: string | null = null;
  private tokenExpiresAt = 0;

  constructor(
    private readonly tenantId: string,
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly senderMailbox: string,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  private async getToken(): Promise<string> {
    if (this.token && Date.now() < this.tokenExpiresAt) return this.token;
    const res = await this.fetchImpl(
      `https://login.microsoftonline.com/${encodeURIComponent(this.tenantId)}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: this.clientId,
          client_secret: this.clientSecret,
          scope: "https://graph.microsoft.com/.default",
          grant_type: "client_credentials",
        }),
      },
    );
    if (!res.ok) {
      throw new Error(`Anmeldung bei Microsoft fehlgeschlagen (${res.status})`);
    }
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) throw new Error("Anmeldung bei Microsoft: kein Token erhalten");
    this.token = data.access_token;
    this.tokenExpiresAt = Date.now() + ((data.expires_in ?? 3600) - 300) * 1000;
    return this.token;
  }

  async send(message: MailMessage): Promise<void> {
    const token = await this.getToken();
    const res = await this.fetchImpl(
      `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.senderMailbox)}/sendMail`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          message: {
            subject: message.subject,
            body: { contentType: "HTML", content: message.html },
            toRecipients: message.to.map((address) => ({ emailAddress: { address } })),
            ...(message.attachments?.length
              ? {
                  attachments: message.attachments.map((a) => ({
                    "@odata.type": "#microsoft.graph.fileAttachment",
                    name: a.name,
                    contentType: a.contentType,
                    contentBytes: Buffer.from(a.content, "utf-8").toString("base64"),
                  })),
                }
              : {}),
          },
          saveToSentItems: true,
        }),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Mailversand fehlgeschlagen (${res.status}): ${text.slice(0, 200)}`);
    }
  }
}
