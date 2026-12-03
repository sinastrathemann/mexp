/**
 * Auslöser für Event-Mails (Runde 8). Werden aus den Routen nach erfolgreicher Aktion
 * aufgerufen; Fehler hier dürfen die Aktion nie beeinflussen (queueMail wirft nicht,
 * zusätzlich try/catch für Template-Fehler).
 */
import { rootLogger } from "@mexp/shared";
import { queueMail } from "./mail-service.js";
import {
  type MailEventInfo,
  promotedMail,
  registrationMail,
  requestReceivedMail,
  withdrawnMail,
} from "./mail-templates.js";

const log = rootLogger.child({ module: "event-mails" });

export interface MailPerson {
  email: string | null | undefined;
  name: string | null | undefined;
}

/** Aus einem (gemergten) Event-Datensatz die für Mails nötigen Felder lesen. */
export function toMailEvent(evt: Record<string, unknown>): MailEventInfo {
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
  return {
    id: String(evt.id),
    title: str(evt.title) ?? "Event",
    startAt: str(evt.startAt),
    endAt: str(evt.endAt),
    timeTbd: evt.timeTbd === true,
    location: str(evt.location),
  };
}

function safely(fn: () => void) {
  try {
    fn();
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "event mail skipped");
  }
}

const icsAttachment = (ics: string | null) =>
  ics ? [{ name: "termin.ics", contentType: "text/calendar", content: ics }] : undefined;

export function mailRequestReceived(
  person: MailPerson,
  request: { category: string; fixedDate: string | null; proposedDates: string },
  actorId: string,
) {
  safely(() => {
    const m = requestReceivedMail({ requesterName: person.name ?? null, ...request });
    queueMail({ kind: "request_received", to: [person.email ?? ""], ...m, triggeredBy: actorId });
  });
}

export function mailRegistration(
  evt: MailEventInfo,
  person: MailPerson,
  status: "registered" | "waitlisted" | "declined",
  waitlistPosition: number | null,
  ics: string | null,
  actorId: string,
) {
  safely(() => {
    const m = registrationMail(evt, status, person.name ?? null, waitlistPosition);
    const attachments = status === "registered" ? icsAttachment(ics) : undefined;
    queueMail({
      kind:
        status === "registered"
          ? "registration_confirmed"
          : status === "waitlisted"
            ? "registration_waitlisted"
            : "registration_declined",
      to: [person.email ?? ""],
      ...m,
      ...(attachments ? { attachments } : {}),
      eventId: evt.id,
      triggeredBy: actorId,
    });
  });
}

export function mailWithdrawn(evt: MailEventInfo, person: MailPerson, actorId: string) {
  safely(() => {
    const m = withdrawnMail(evt, person.name ?? null);
    queueMail({
      kind: "registration_withdrawn",
      to: [person.email ?? ""],
      ...m,
      eventId: evt.id,
      triggeredBy: actorId,
    });
  });
}

export function mailPromoted(
  evt: MailEventInfo,
  person: MailPerson,
  ics: string | null,
  actorId: string,
) {
  safely(() => {
    const m = promotedMail(evt, person.name ?? null);
    const attachments = icsAttachment(ics);
    queueMail({
      kind: "waitlist_promoted",
      to: [person.email ?? ""],
      ...m,
      ...(attachments ? { attachments } : {}),
      eventId: evt.id,
      triggeredBy: actorId,
    });
  });
}
