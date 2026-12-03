/**
 * Mailtexte (Runde 8). Bewusst schlicht: deutsches Outlook-taugliches HTML ohne externe
 * Bilder/Skripte. Alle Nutzereingaben werden escaped.
 */
import { mailConfig } from "./mail-service.js";

export interface MailEventInfo {
  id: string;
  title: string;
  startAt: string | null;
  endAt: string | null;
  timeTbd?: boolean;
  location?: string | null;
}

export function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Freitext (Zeilenumbrüche) → HTML-Absätze */
export function textToHtml(text: string): string {
  return text
    .trim()
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p).replaceAll("\n", "<br>")}</p>`)
    .join("\n");
}

const TZ = "Europe/Berlin";

export function formatEventWhen(e: MailEventInfo): string {
  if (!e.startAt) return "Termin folgt";
  const start = new Date(e.startAt);
  if (e.timeTbd) {
    const day = start.toLocaleDateString("de-DE", { dateStyle: "full", timeZone: "UTC" });
    return `${day} (Uhrzeit folgt)`;
  }
  const day = start.toLocaleDateString("de-DE", { dateStyle: "full", timeZone: TZ });
  const from = start.toLocaleTimeString("de-DE", { timeStyle: "short", timeZone: TZ });
  if (!e.endAt) return `${day}, ${from} Uhr`;
  const end = new Date(e.endAt);
  const sameDay =
    end.toLocaleDateString("de-DE", { timeZone: TZ }) ===
    start.toLocaleDateString("de-DE", { timeZone: TZ });
  const to = end.toLocaleTimeString("de-DE", { timeStyle: "short", timeZone: TZ });
  return sameDay
    ? `${day}, ${from}–${to} Uhr`
    : `${day}, ${from} Uhr bis ${end.toLocaleDateString("de-DE", { dateStyle: "full", timeZone: TZ })}, ${to} Uhr`;
}

function eventLink(eventId: string, query = ""): string | null {
  const { publicUrl } = mailConfig();
  return publicUrl ? `${publicUrl}/events/${encodeURIComponent(eventId)}${query}` : null;
}

function layout(title: string, bodyHtml: string, link?: { url: string | null; label: string }) {
  const button =
    link?.url != null
      ? `<p style="margin:24px 0"><a href="${escapeHtml(link.url)}" style="background:#f07d00;color:#ffffff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:600">${escapeHtml(link.label)}</a></p>`
      : "";
  return `<!doctype html><html><body style="font-family:Segoe UI,Arial,sans-serif;font-size:15px;line-height:1.5;color:#1a1a1a">
<h2 style="margin:0 0 12px">${escapeHtml(title)}</h2>
${bodyHtml}
${button}
<p style="color:#666;font-size:13px;margin-top:32px">Viele Grüße<br>dein Team Experience Management</p>
<p style="color:#999;font-size:12px">Diese Mail wurde automatisch aus mEXP (mindsquare Experience Plattform) verschickt.</p>
</body></html>`;
}

function eventFacts(e: MailEventInfo): string {
  const rows = [`<strong>Wann:</strong> ${escapeHtml(formatEventWhen(e))}`];
  if (e.location) rows.push(`<strong>Wo:</strong> ${escapeHtml(e.location)}`);
  return `<p style="background:#f6f6f6;padding:12px 16px;border-radius:6px">${rows.join("<br>")}</p>`;
}

const greet = (name: string | null | undefined) =>
  `<p>Hallo${name ? ` ${escapeHtml(name.split(" ")[0] ?? name)}` : ""},</p>`;

export function requestReceivedMail(input: {
  requesterName: string | null;
  category: string;
  fixedDate: string | null;
  proposedDates: string;
}) {
  const when = input.fixedDate
    ? new Date(input.fixedDate).toLocaleDateString("de-DE", { dateStyle: "long", timeZone: TZ })
    : input.proposedDates.trim() || "noch offen";
  const { publicUrl } = mailConfig();
  return {
    subject: `Deine Eventanfrage ist eingegangen: ${input.category}`,
    html: layout(
      "Danke! Deine Eventanfrage ist eingegangen.",
      `${greet(input.requesterName)}
<p>wir haben deine Eventanfrage erhalten. Jemand aus dem Team Experience Management meldet sich bei dir.</p>
<p style="background:#f6f6f6;padding:12px 16px;border-radius:6px"><strong>Art:</strong> ${escapeHtml(input.category)}<br><strong>Termin:</strong> ${escapeHtml(when)}</p>
<p>Den Stand deiner Anfrage siehst du jederzeit in mEXP unter „Meine Anfragen“.</p>`,
      { url: publicUrl ? `${publicUrl}/event-requests` : null, label: "Meine Anfragen öffnen" },
    ),
  };
}

export function registrationMail(
  e: MailEventInfo,
  status: "registered" | "waitlisted" | "declined",
  name: string | null,
  waitlistPosition: number | null,
) {
  if (status === "waitlisted") {
    return {
      subject: `Warteliste: ${e.title}`,
      html: layout(
        `Du stehst auf der Warteliste für „${e.title}“`,
        `${greet(name)}
<p>das Event ist gerade voll – du stehst auf der Warteliste${waitlistPosition ? ` (Platz ${waitlistPosition})` : ""}. Sobald ein Platz frei wird und du nachrückst, bekommst du eine Mail.</p>
${eventFacts(e)}`,
        { url: eventLink(e.id), label: "Event in mEXP öffnen" },
      ),
    };
  }
  if (status === "declined") {
    return {
      subject: `Danke für deine Rückmeldung: ${e.title}`,
      html: layout(
        "Danke für deine Rückmeldung",
        `${greet(name)}
<p>du hast angegeben, dass du bei „${escapeHtml(e.title)}“ nicht dabei bist. Falls sich das ändert, kannst du deine Angaben in mEXP anpassen, solange die Anmeldung offen ist.</p>`,
        { url: eventLink(e.id), label: "Event in mEXP öffnen" },
      ),
    };
  }
  return {
    subject: `Anmeldebestätigung: ${e.title}`,
    html: layout(
      `Du bist angemeldet für „${e.title}“`,
      `${greet(name)}
<p>schön, dass du dabei bist! Deine Anmeldung ist bestätigt.</p>
${eventFacts(e)}
<p>Im Anhang findest du den Termin für deinen Kalender. Falls du doch nicht teilnehmen kannst, melde dich bitte in mEXP ab.</p>`,
      { url: eventLink(e.id), label: "Event in mEXP öffnen" },
    ),
  };
}

export function withdrawnMail(e: MailEventInfo, name: string | null) {
  return {
    subject: `Abmeldung bestätigt: ${e.title}`,
    html: layout(
      "Deine Abmeldung ist eingegangen",
      `${greet(name)}
<p>du hast dich von „${escapeHtml(e.title)}“ abgemeldet. Schade, dass es nicht klappt – vielleicht beim nächsten Mal!</p>
<p>Falls du den Termin schon im Kalender hast, kannst du ihn dort löschen.</p>`,
    ),
  };
}

export function promotedMail(e: MailEventInfo, name: string | null) {
  return {
    subject: `Du bist nachgerückt: ${e.title}`,
    html: layout(
      `Gute Nachricht: Du bist dabei bei „${e.title}“`,
      `${greet(name)}
<p>es ist ein Platz frei geworden – du bist von der Warteliste nachgerückt und jetzt angemeldet.</p>
${eventFacts(e)}
<p>Im Anhang findest du den Termin für deinen Kalender.</p>`,
      { url: eventLink(e.id), label: "Event in mEXP öffnen" },
    ),
  };
}

/** Nachricht des Teams an Teilnehmende (Terminupdate, Reminder, freie Nachricht). */
export function eventMessageMail(e: MailEventInfo, subject: string, text: string) {
  return {
    subject,
    html: layout(e.title, `${textToHtml(text)}\n${eventFacts(e)}`, {
      url: eventLink(e.id),
      label: "Event in mEXP öffnen",
    }),
  };
}

export function testMail(recipientName: string | null) {
  return {
    subject: "Testmail aus mEXP",
    html: layout(
      "Testmail aus mEXP",
      `${greet(recipientName)}<p>wenn du diese Mail liest, funktioniert der Mailversand aus mEXP.</p>`,
    ),
  };
}
