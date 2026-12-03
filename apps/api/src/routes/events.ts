// Dev-mode persistence enabled
import { randomUUID } from "node:crypto";
import { zValidator } from "@hono/zod-validator";
import {
  checkInParticipant,
  createEvent,
  getEvent,
  getOwnParticipation,
  listEvents,
  listParticipants,
  markNoShow,
  promoteFromWaitlist,
  registerForEvent,
  transitionEventStatus,
  updateEvent,
  withdrawFromEvent,
} from "@mexp/application";
import { getHubUser } from "@mexp/auth";
import {
  EVENT_STATUSES,
  EVENT_TYPES,
  EVENT_VISIBILITIES,
  InvalidEventDatesError,
  InvalidEventStatusTransitionError,
  canTransition,
  isEventStatus,
} from "@mexp/domain";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { events, audit, env, participations } from "../deps.js";
import { persistentMap } from "../dev-persistence.js";
import { mailPromoted, mailRegistration, mailWithdrawn, toMailEvent } from "../mail/event-mails.js";
import { listMailLog, mailStatus, queueMail } from "../mail/mail-service.js";
import { eventMessageMail } from "../mail/mail-templates.js";
import { buildOneNoteImportedEvents, isOneNoteEventId } from "../onenote-import.js";
import {
  type ExportParticipant,
  type ExportQuestion,
  buildParticipantsWorkbook,
} from "../participants-export.js";
import { copyEventExtras } from "../project-plan/duplicate-extras.js";
import { TEAM_ROLES, isProject } from "../project-plan/model.js";
import { mexpUserStore, requireMexpRole, resolveMexpRoles } from "./_user-resolution.js";
import {
  type DevAnswer,
  OTHER_TEXT_MAX,
  declinesAttendance,
  devAnswerStore,
  devFormStore,
  devLiveParticipantsStore,
  normalizeAnswers,
  validateAnswers,
} from "./registration-form.js";

const eventTypeSchema = z.enum(EVENT_TYPES);
const eventVisibilitySchema = z.enum(EVENT_VISIBILITIES);
const eventStatusSchema = z.enum(EVENT_STATUSES);
const isoDateSchema = z.string().datetime({ offset: true });

// Runde 8: Kalenderdatei für Bestätigungsmails (null ohne Termin)
function icsForEvent(evt: Record<string, unknown>): string | null {
  if (typeof evt.startAt !== "string" || typeof evt.endAt !== "string") return null;
  return buildIcs({
    id: String(evt.id),
    title: String(evt.title ?? "mEXP Event"),
    description: String(evt.description ?? ""),
    location:
      String(evt.location ?? "") +
      (evt.locationDetails ? `\n\n${String(evt.locationDetails)}` : ""),
    startAt: evt.startAt,
    endAt: evt.endAt,
    allDay: evt.timeTbd === true,
  });
}
function mergedDevEvent(id: string): Record<string, unknown> | null {
  const base = findDevBaseEvent(id);
  return base ? (applyOverride(base) as Record<string, unknown>) : null;
}

// Runde 7: Beginn und Ende nur gemeinsam setzen oder gemeinsam leeren.
function datePairOk(v: {
  startAt?: string | null | undefined;
  endAt?: string | null | undefined;
}): boolean {
  if (v.startAt === undefined && v.endAt === undefined) return true;
  return (v.startAt ?? null) === null ? (v.endAt ?? null) === null : (v.endAt ?? null) !== null;
}
const datePairMessage = {
  message: "Beginn und Ende gehören zusammen (beide angeben oder beide leer lassen).",
  path: ["endAt"],
};

// Runde 7: Ohne Termin bleibt ein Event Entwurf (oder wird abgesagt).
const STATUSES_WITHOUT_DATE = new Set(["draft", "cancelled"]);
const dateRequired = {
  error: {
    code: "DATE_REQUIRED",
    message: "Bitte zuerst einen Termin eintragen. Ohne Termin bleibt das Event ein Entwurf.",
  },
};
function hasDate(evt: object): boolean {
  const startAt = (evt as { startAt?: unknown }).startAt;
  return typeof startAt === "string" && startAt !== "";
}
const toIsoOrNull = (v: string | null) => (v === null ? null : new Date(v).toISOString());

const createEventSchema = z
  .object({
    title: z.string().min(1).max(200),
    // Rich-Text-HTML aus dem Editor — Markup braucht mehr Platz als reiner Text
    description: z.string().max(20000).default(""),
    eventType: eventTypeSchema,
    visibility: eventVisibilitySchema.default("internal"),
    // Runde 7: null = Termin noch offen (nur im Datei-Modus; Event bleibt Entwurf)
    startAt: isoDateSchema.nullable(),
    endAt: isoDateSchema.nullable(),
    // Uhrzeit steht noch nicht fest: nur das Datum zählt, Kalender als Ganztagstermin
    timeTbd: z.boolean().default(false),
    location: z.string().max(500).nullable().default(null),
    locationDetails: z.string().max(5000).nullable().default(null),
    capacity: z.number().int().positive().nullable().default(null),
    registrationDeadline: isoDateSchema.nullable().optional(),
    audienceScope: z.enum(["all", "roles", "emails", "teams", "departments"]).default("all"),
    audienceRoles: z.array(z.string().max(64)).max(20).default([]),
    audienceEmails: z.array(z.string().email()).max(200).default([]),
    audienceTeams: z.array(z.string().max(200)).max(100).default([]),
    audienceDepartments: z.array(z.string().max(200)).max(100).default([]),
  })
  .refine(datePairOk, datePairMessage);

const updateEventSchema = z
  .object({
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(20000).optional(),
    eventType: eventTypeSchema.optional(),
    visibility: eventVisibilitySchema.optional(),
    startAt: isoDateSchema.nullable().optional(),
    endAt: isoDateSchema.nullable().optional(),
    timeTbd: z.boolean().optional(),
    location: z.string().max(500).nullable().optional(),
    locationDetails: z.string().max(5000).nullable().optional(),
    capacity: z.number().int().positive().nullable().optional(),
    registrationDeadline: isoDateSchema.nullable().optional(),
    audienceScope: z.enum(["all", "roles", "emails", "teams", "departments"]).optional(),
    audienceRoles: z.array(z.string().max(64)).max(20).optional(),
    audienceEmails: z.array(z.string().email()).max(200).optional(),
    audienceTeams: z.array(z.string().max(200)).max(100).optional(),
    audienceDepartments: z.array(z.string().max(200)).max(100).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "Mindestens ein Feld muss gesetzt sein" })
  .refine(datePairOk, datePairMessage);

const transitionSchema = z.object({ status: eventStatusSchema });

const listQuerySchema = z.object({
  status: eventStatusSchema.optional(),
  mine: z.enum(["true", "false"]).optional(),
  archived: z.enum(["true", "false"]).optional(),
});

// Schreibrechte: anlegen + bearbeiten. Werkstudent dürfen mitarbeiten, aber NICHT löschen.
const WRITE_ROLES = ["admin", "manager", "event_office", "werkstudent"] as const;

// Dev-Mode: Override-Store für Events (eventId → Patch)
// Persistiert in apps/api/data/event-overrides.json — bleibt bei Neustarts erhalten
// Exportiert, damit lesende Routen (z. B. dashboard.ts) DIESELBE Instanz benutzen.
// Eine zweite persistentMap auf dieselbe Datei liest nur beim Prozessstart und
// friert danach ein — siehe Audit-Finding FUN-08.
export const devEventOverrideStore = persistentMap<Record<string, unknown>>("event-overrides");

export function applyOverride<T extends { id: string }>(event: T): T {
  const ov = devEventOverrideStore.get(event.id);
  if (!ov) return event;
  return { ...event, ...ov };
}

/**
 * Zentrale Archiv-Regel (Spec 2026-11-10-archiv-design.md §1).
 * - Override `_archived: true/false` gewinnt immer.
 * - Fehlt das Feld: OneNote-Termine gelten als archiviert, alles andere als aktiv.
 *   So bleiben Live-Events ohne jede Datenänderung sichtbar.
 */
export function isEventArchived(
  eventId: string,
  override: Record<string, unknown> | undefined,
): boolean {
  const flag = override?._archived;
  if (flag === true) return true;
  if (flag === false) return false;
  return isOneNoteEventId(eventId);
}

/** Anmeldung vom Event-Team per Button geschlossen? Fehlt das Feld: offen. */
export function isRegistrationManuallyClosed(override: Record<string, unknown> | undefined) {
  return override?._registrationClosed === true;
}

/**
 * Warum eine Selbst-Anmeldung gerade nicht geht (null = möglich, soweit es Frist und
 * manuelles Schließen betrifft). Prüft das zusammengeführte Event (Basis + Override),
 * damit auch eine schon beim Anlegen gesetzte Frist greift.
 */
function registrationBlock(id: string): { code: string; message: string } | null {
  if (isProject(id)) {
    return { code: "REGISTRATION_CLOSED", message: "Für Projekte gibt es keine Anmeldung." };
  }
  const base = findDevBaseEvent(id);
  const event = base ? applyOverride(base) : undefined;
  if (isRegistrationManuallyClosed(devEventOverrideStore.get(id))) {
    return {
      code: "REGISTRATION_CLOSED",
      message: "Die Anmeldung wurde vom Event-Team geschlossen.",
    };
  }
  const deadline = event?.registrationDeadline;
  if (typeof deadline === "string") {
    const ms = new Date(deadline).getTime();
    if (Number.isFinite(ms) && ms < Date.now()) {
      return {
        code: "REGISTRATION_CLOSED",
        message: "Die Anmeldefrist für dieses Event ist abgelaufen.",
      };
    }
  }
  return null;
}

// Dev-Mode (file-store — Design-Spec §3.4): Store für neu angelegte Events.
// Persistiert in apps/api/data/created-events.json — bleibt bei Neustarts erhalten.
// Ergänzt die statische Mock-Liste um "echte" per POST /api/events angelegte Events,
// damit Create/Update/Delete/Status-Transition ohne DATABASE_URL vollständig funktionieren.
export interface DevEventRecord {
  id: string;
  [key: string]: unknown;
}

// Exportiert — gleiche Begruendung wie bei devEventOverrideStore (FUN-08).
export const devCreatedEventsStore = persistentMap<DevEventRecord>("created-events");

export function listDevBaseEvents(): DevEventRecord[] {
  const baseEvents = [
    ...(env.NODE_ENV === "production" ? [] : (buildMockEventList() as unknown as DevEventRecord[])),
    ...buildOneNoteImportedEvents(),
    ...Array.from(devCreatedEventsStore.values()),
  ] as DevEventRecord[];

  return baseEvents;
}

export function findDevBaseEvent(id: string): DevEventRecord | undefined {
  return devCreatedEventsStore.get(id) ?? listDevBaseEvents().find((e) => e.id === id);
}

export interface DevEventCreateInput {
  title: string;
  description: string;
  eventType: string;
  visibility: string;
  startAt: string | null;
  endAt: string | null;
  timeTbd?: boolean;
  location: string | null;
  locationDetails?: string | null;
  capacity: number | null;
  registrationDeadline?: string | null;
  ownerId: string;
  audienceScope?: string;
  audienceRoles?: string[];
  audienceEmails?: string[];
  audienceTeams?: string[];
  audienceDepartments?: string[];
}

// Exportiert für Wiederverwendung durch blueprints.ts (Blueprint → Event im Dev-Mode).
export function createDevEvent(input: DevEventCreateInput): DevEventRecord {
  if (
    input.startAt !== null &&
    input.endAt !== null &&
    new Date(input.endAt).getTime() <= new Date(input.startAt).getTime()
  ) {
    throw new InvalidEventDatesError();
  }
  const now = new Date().toISOString();
  const event: DevEventRecord = {
    id: randomUUID(),
    title: input.title,
    description: input.description,
    eventType: input.eventType,
    visibility: input.visibility,
    status: "draft",
    startAt: input.startAt,
    endAt: input.endAt,
    timeTbd: input.timeTbd ?? false,
    location: input.location,
    locationDetails: input.locationDetails ?? null,
    capacity: input.capacity,
    registrationDeadline: input.registrationDeadline ?? null,
    ownerId: input.ownerId,
    audienceScope: input.audienceScope ?? "all",
    audienceRoles: input.audienceRoles ?? [],
    audienceEmails: input.audienceEmails ?? [],
    audienceTeams: input.audienceTeams ?? [],
    audienceDepartments: input.audienceDepartments ?? [],
    createdAt: now,
    updatedAt: now,
  };
  devCreatedEventsStore.set(event.id, event);
  return event;
}

function buildMockEventList() {
  const now = new Date();
  const inDays = (d: number) => new Date(now.getTime() + d * 86400000).toISOString();
  const addHours = (iso: string, h: number) =>
    new Date(new Date(iso).getTime() + h * 3600000).toISOString();
  const ownerId = "550e8400-e29b-41d4-a716-446655440000";
  return [
    {
      id: "evt-001",
      title: "Code & Pizza — Frontend Night",
      description: "Lockerer Code-Abend rund um React, Vite und neue UI-Pattern.",
      eventType: "team",
      visibility: "internal",
      status: "open",
      startAt: inDays(7),
      endAt: addHours(inDays(7), 3),
      location: "Bielefeld HQ",
      capacity: 20,
      ownerId,
      createdAt: inDays(-14),
      updatedAt: inDays(-1),
    },
    {
      id: "evt-002",
      title: "Sommerfest 2026",
      description: "Unser jährliches Betriebsfest — alle Standorte, ein Abend.",
      eventType: "mindsquare",
      visibility: "internal",
      status: "planned",
      startAt: inDays(45),
      endAt: addHours(inDays(45), 6),
      location: "Heidewald",
      capacity: 150,
      ownerId,
      createdAt: inDays(-30),
      updatedAt: inDays(-3),
    },
    {
      id: "evt-003",
      title: "Q2 Strategie-Tag",
      description: "Strategieklausur der Geschäftsführung für die Q2-Planung.",
      eventType: "strategy",
      visibility: "internal",
      status: "running",
      startAt: inDays(-1),
      endAt: inDays(2),
      location: "Online",
      capacity: 30,
      ownerId,
      createdAt: inDays(-21),
      updatedAt: inDays(-1),
    },
    {
      id: "evt-004",
      title: "Onboarding Welcome Day",
      description: "Willkommenstag für neue Kolleg:innen — Tour, Tools, Team.",
      eventType: "office",
      visibility: "internal",
      status: "open",
      startAt: inDays(14),
      endAt: addHours(inDays(14), 8),
      location: "Bielefeld HQ",
      capacity: 12,
      ownerId,
      createdAt: inDays(-10),
      updatedAt: inDays(-1),
    },
    {
      id: "evt-005",
      title: "Padel & Pizza Evening",
      description: "Feelgood-Abend: Padel-Plätze, Pizza und gute Laune.",
      eventType: "feelgood",
      visibility: "internal",
      status: "open",
      startAt: inDays(21),
      endAt: addHours(inDays(21), 3),
      location: "Padelhaus Bielefeld",
      capacity: 24,
      ownerId,
      createdAt: inDays(-7),
      updatedAt: inDays(-1),
    },
    {
      id: "evt-006",
      title: "SAP Bereich All-Hands",
      description: "Quartalsupdate des SAP-Bereichs: Roadmap, Wins, Lessons Learned.",
      eventType: "division",
      visibility: "internal",
      status: "planned",
      startAt: inDays(28),
      endAt: addHours(inDays(28), 2),
      location: "Online",
      capacity: 80,
      ownerId,
      createdAt: inDays(-12),
      updatedAt: inDays(-2),
    },
    {
      id: "evt-007",
      title: "Brauerei-Tour Bielefeld",
      description: "Local Experience: Führung durch eine ostwestfälische Hausbrauerei.",
      eventType: "local_experience",
      visibility: "internal",
      status: "draft",
      startAt: inDays(60),
      endAt: addHours(inDays(60), 4),
      location: "Brauerei Joh. Albrecht",
      capacity: 18,
      ownerId,
      createdAt: inDays(-2),
      updatedAt: inDays(-1),
    },
  ];
}

export const eventRoutes = new Hono();

eventRoutes.get("/", zValidator("query", listQuerySchema), async (c) => {
  if (!env.DATABASE_URL) {
    const baseEvents = listDevBaseEvents();
    const user = getHubUser(c);
    const userRoles = resolveMexpRoles(c);
    const userEmail = (user.email ?? "").toLowerCase();
    // Rollen, die Events managen (alle Status sehen): admin, manager, event_office, budget_owner, werkstudent
    const isPrivilegedRole = userRoles.some((r) =>
      ["admin", "manager", "event_office", "budget_owner", "werkstudent"].includes(r),
    );
    const isTeamRole = userRoles.some((r) => (TEAM_ROLES as readonly string[]).includes(r));
    // Nicht-privilegierte User (Teilnehmer/Read-Only) sehen nur diese Status:
    const VISIBLE_STATUSES_FOR_PARTICIPANT = new Set(["planned", "open", "running"]);

    const wantArchived = c.req.valid("query").archived === "true";
    const events = baseEvents
      .map(applyOverride)
      .filter((e) => (e as unknown as { _deleted?: boolean })._deleted !== true)
      .filter((e) => isEventArchived(e.id, devEventOverrideStore.get(e.id)) === wantArchived)
      // Status-Filter: Teilnehmer sehen nur geplant/anmeldung-offen/läuft
      .filter((e) => {
        if (isPrivilegedRole) return true;
        const status = String((e as unknown as { status?: string }).status ?? "");
        return VISIBLE_STATUSES_FOR_PARTICIPANT.has(status);
      })
      // Projekte (Feedback-Runde 5) sind interne Vorhaben — nur das Event-Team sieht sie.
      .filter((e) => isTeamRole || !isProject(e.id))
      // Teilnehmerkreis-Filter: Admins/Manager etc. sehen immer alles, andere nur ihre Events
      .filter((e) => {
        if (isPrivilegedRole) return true;
        const scope = (e as unknown as { audienceScope?: string }).audienceScope ?? "all";
        if (scope === "all") return true;
        if (scope === "roles") {
          const allowed = (e as unknown as { audienceRoles?: string[] }).audienceRoles ?? [];
          return userRoles.some((r) => allowed.includes(r));
        }
        if (scope === "emails") {
          const allowed = (
            (e as unknown as { audienceEmails?: string[] }).audienceEmails ?? []
          ).map((s) => s.toLowerCase());
          return allowed.includes(userEmail);
        }
        if (scope === "teams") {
          const allowed = (e as unknown as { audienceTeams?: string[] }).audienceTeams ?? [];
          const currentUser = mexpUserStore.get(user.id);
          const userTeam = currentUser?.team;
          return userTeam !== undefined && userTeam !== null && allowed.includes(userTeam);
        }
        if (scope === "departments") {
          const allowed =
            (e as unknown as { audienceDepartments?: string[] }).audienceDepartments ?? [];
          const currentUser = mexpUserStore.get(user.id);
          const userDept = currentUser?.department;
          return userDept !== undefined && userDept !== null && allowed.includes(userDept);
        }
        return true;
      })
      // Anmeldezahlen für die Übersicht (Bearbeiter:innen sehen "12 / 30")
      .map((e) => {
        const participants = getDevParticipants(e.id);
        return {
          ...e,
          registrationClosed: isRegistrationManuallyClosed(devEventOverrideStore.get(e.id)),
          // Nur gelesen aus Plan-Meta (Runde 5) — Teilnehmer bekommen Projekte gar nicht erst
          kind: isProject(e.id) ? "project" : "event",
          registeredCount: participants.filter(
            (p) => p.status === "registered" || p.status === "attended",
          ).length,
          waitlistCount: participants.filter((p) => p.status === "waitlisted").length,
        };
      });
    return c.json({ events });
  }

  const q = c.req.valid("query");
  const user = getHubUser(c);
  const filter: { status?: (typeof EVENT_STATUSES)[number]; ownerId?: string } = {};
  if (q.status) filter.status = q.status;
  if (q.mine === "true") filter.ownerId = user.id;
  const list = await listEvents(filter, { events });
  return c.json({ events: list });
});

eventRoutes.post(
  "/",
  requireMexpRole(...WRITE_ROLES),
  zValidator("json", createEventSchema),
  async (c) => {
    const input = c.req.valid("json");
    const actorId = getHubUser(c).id;

    if (!env.DATABASE_URL) {
      const event = createDevEvent({
        title: input.title,
        description: input.description,
        eventType: input.eventType,
        visibility: input.visibility,
        startAt: toIsoOrNull(input.startAt),
        endAt: toIsoOrNull(input.endAt),
        timeTbd: input.startAt === null ? false : input.timeTbd,
        location: input.location,
        locationDetails: input.locationDetails,
        capacity: input.capacity,
        registrationDeadline: input.registrationDeadline
          ? new Date(input.registrationDeadline).toISOString()
          : null,
        ownerId: actorId,
        audienceScope: input.audienceScope,
        audienceRoles: input.audienceRoles,
        audienceEmails: input.audienceEmails,
        audienceTeams: input.audienceTeams,
        audienceDepartments: input.audienceDepartments,
      });
      return c.json({ event }, 201);
    }

    // Postgres-Modus: Termin bleibt Pflicht (Spalten NOT NULL)
    if (input.startAt === null || input.endAt === null) return c.json(dateRequired, 400);
    const event = await createEvent(
      {
        title: input.title,
        description: input.description,
        eventType: input.eventType,
        visibility: input.visibility,
        startAt: new Date(input.startAt),
        endAt: new Date(input.endAt),
        location: input.location,
        locationDetails: input.locationDetails,
        capacity: input.capacity,
        ownerId: actorId,
      },
      actorId,
      { events, audit },
    );
    return c.json({ event }, 201);
  },
);

const bulkStatusSchema = z.object({
  eventIds: z.array(z.string().min(1)).min(1).max(100),
  status: eventStatusSchema,
});

// Portfolio-Verwaltung: mehrere Events auf einmal auf einen neuen Status setzen
// (z.B. 18 OneNote-Import-Drafts gesammelt auf "planned"/"open" schalten).
// Ändert ausschließlich den Status — keine Seiteneffekte auf andere Felder.
eventRoutes.post(
  "/bulk/status",
  requireMexpRole(...WRITE_ROLES),
  zValidator("json", bulkStatusSchema),
  async (c) => {
    const { eventIds, status } = c.req.valid("json");
    const results: Array<{ id: string; ok: boolean; error?: string }> = [];

    if (!env.DATABASE_URL) {
      for (const id of eventIds) {
        const evt = findDevBaseEvent(id);
        if (!evt) {
          results.push({ id, ok: false, error: "NOT_FOUND" });
          continue;
        }
        if (!STATUSES_WITHOUT_DATE.has(status) && !hasDate(applyOverride(evt))) {
          results.push({ id, ok: false, error: "DATE_REQUIRED" });
          continue;
        }
        const current = devEventOverrideStore.get(id) ?? {};
        devEventOverrideStore.set(id, {
          ...current,
          status,
          updatedAt: new Date().toISOString(),
        });
        results.push({ id, ok: true });
      }
      const ok = results.filter((r) => r.ok).length;
      const failed = results.filter((r) => !r.ok).length;
      return c.json({ ok: true, updated: ok, failed, results });
    }

    return c.json(
      { error: { code: "NOT_IMPLEMENTED", message: "Bulk-Status nur im Dev-Mode verfügbar" } },
      501,
    );
  },
);

eventRoutes.get("/:id", async (c) => {
  const id = c.req.param("id");
  if (!env.DATABASE_URL) {
    const now = new Date();
    const inDays = (d: number) => new Date(now.getTime() + d * 86400000).toISOString();
    const addHours = (iso: string, h: number) =>
      new Date(new Date(iso).getTime() + h * 3600000).toISOString();
    const mock: Record<string, ReturnType<typeof JSON.parse>> = {
      "evt-001": {
        id: "evt-001",
        title: "Code & Pizza — Frontend Night",
        description:
          "Lockerer Code-Abend rund um React, Vite und neue UI-Pattern. Kollaboratives Pairing, Demo-Slots, Pizza und Getränke. Ideal zum Netzwerken über Bereiche hinweg.",
        eventType: "team",
        visibility: "internal",
        status: "open",
        startAt: inDays(7),
        endAt: addHours(inDays(7), 3),
        location: "Bielefeld HQ",
        capacity: 20,
        ownerId: "550e8400-e29b-41d4-a716-446655440000",
        createdAt: inDays(-14),
        updatedAt: inDays(-1),
      },
      "evt-002": {
        id: "evt-002",
        title: "Sommerfest 2026",
        description:
          "Unser jährliches Betriebsfest mit allen Standorten. BBQ, Live-Musik, Lawn-Games und Familien-Bereich. Anmeldung bis 4 Wochen vorher.",
        eventType: "mindsquare",
        visibility: "internal",
        status: "planned",
        startAt: inDays(45),
        endAt: addHours(inDays(45), 6),
        location: "Heidewald",
        capacity: 150,
        ownerId: "550e8400-e29b-41d4-a716-446655440000",
        createdAt: inDays(-30),
        updatedAt: inDays(-3),
      },
      "evt-003": {
        id: "evt-003",
        title: "Q2 Strategie-Tag",
        description:
          "Strategieklausur der Geschäftsführung für die Q2-Planung. OKR-Review, Roadmap-Alignment, Investitionsentscheidungen.",
        eventType: "strategy",
        visibility: "internal",
        status: "running",
        startAt: inDays(-1),
        endAt: inDays(2),
        location: "Online",
        capacity: 30,
        ownerId: "550e8400-e29b-41d4-a716-446655440000",
        createdAt: inDays(-21),
        updatedAt: inDays(-1),
      },
      "evt-004": {
        id: "evt-004",
        title: "Onboarding Welcome Day",
        description:
          "Willkommenstag für neue Kolleg:innen — Rundgang durchs HQ, Tools-Setup, Buddy-Match und gemeinsames Mittagessen.",
        eventType: "office",
        visibility: "internal",
        status: "open",
        startAt: inDays(14),
        endAt: addHours(inDays(14), 8),
        location: "Bielefeld HQ",
        capacity: 12,
        ownerId: "550e8400-e29b-41d4-a716-446655440000",
        createdAt: inDays(-10),
        updatedAt: inDays(-1),
      },
      "evt-005": {
        id: "evt-005",
        title: "Padel & Pizza Evening",
        description:
          "Feelgood-Abend: Padel-Plätze für Anfänger und Profis, danach Pizza und kalte Getränke. Schläger werden gestellt.",
        eventType: "feelgood",
        visibility: "internal",
        status: "open",
        startAt: inDays(21),
        endAt: addHours(inDays(21), 3),
        location: "Padelhaus Bielefeld",
        capacity: 24,
        ownerId: "550e8400-e29b-41d4-a716-446655440000",
        createdAt: inDays(-7),
        updatedAt: inDays(-1),
      },
      "evt-006": {
        id: "evt-006",
        title: "SAP Bereich All-Hands",
        description:
          "Quartalsupdate des SAP-Bereichs: Roadmap-Highlights, Wins der letzten 90 Tage, Lessons Learned und offene Fragerunde.",
        eventType: "division",
        visibility: "internal",
        status: "planned",
        startAt: inDays(28),
        endAt: addHours(inDays(28), 2),
        location: "Online",
        capacity: 80,
        ownerId: "550e8400-e29b-41d4-a716-446655440000",
        createdAt: inDays(-12),
        updatedAt: inDays(-2),
      },
      "evt-007": {
        id: "evt-007",
        title: "Brauerei-Tour Bielefeld",
        description:
          "Local Experience: Geführte Tour durch die Hausbrauerei Joh. Albrecht inkl. Verkostung. Begrenzte Plätze.",
        eventType: "local_experience",
        visibility: "internal",
        status: "draft",
        startAt: inDays(60),
        endAt: addHours(inDays(60), 4),
        location: "Brauerei Joh. Albrecht",
        capacity: 18,
        ownerId: "550e8400-e29b-41d4-a716-446655440000",
        createdAt: inDays(-2),
        updatedAt: inDays(-1),
      },
    };
    const event = (env.NODE_ENV === "production" ? undefined : mock[id]) ?? findDevBaseEvent(id);
    if (!event)
      return c.json({ error: { code: "NOT_FOUND", message: "Event nicht gefunden" } }, 404);
    const merged = applyOverride(event);
    if ((merged as { _deleted?: boolean })._deleted) {
      return c.json({ error: { code: "NOT_FOUND", message: "Event nicht gefunden" } }, 404);
    }
    const viewerIsTeam = resolveMexpRoles(c).some((r) =>
      (TEAM_ROLES as readonly string[]).includes(r),
    );
    if (isProject(id) && !viewerIsTeam) {
      return c.json({ error: { code: "NOT_FOUND", message: "Event nicht gefunden" } }, 404);
    }
    return c.json({
      event: {
        ...merged,
        archived: isEventArchived(id, devEventOverrideStore.get(id)),
        registrationClosed: isRegistrationManuallyClosed(devEventOverrideStore.get(id)),
        kind: isProject(id) ? "project" : "event",
      },
    });
  }
  const event = await getEvent(id, { events });
  return c.json({ event });
});

eventRoutes.patch(
  "/:id",
  requireMexpRole(...WRITE_ROLES),
  zValidator("json", updateEventSchema),
  async (c) => {
    const id = c.req.param("id");
    const input = c.req.valid("json");
    const actorId = getHubUser(c).id;

    if (!env.DATABASE_URL) {
      // Dev-Mode: in den Override-Store schreiben
      const current = devEventOverrideStore.get(id) ?? {};
      const next: Record<string, unknown> = { ...current };
      // Runde 7: Termin entfernen nur bei Entwürfen
      const baseForDate = findDevBaseEvent(id);
      if (
        input.startAt === null &&
        baseForDate &&
        !STATUSES_WITHOUT_DATE.has(String(applyOverride(baseForDate).status))
      ) {
        return c.json(dateRequired, 400);
      }
      if (input.title !== undefined) next.title = input.title;
      if (input.description !== undefined) next.description = input.description;
      if (input.eventType !== undefined) next.eventType = input.eventType;
      if (input.visibility !== undefined) next.visibility = input.visibility;
      if (input.startAt !== undefined) next.startAt = toIsoOrNull(input.startAt);
      if (input.endAt !== undefined) next.endAt = toIsoOrNull(input.endAt);
      if (input.timeTbd !== undefined) next.timeTbd = input.timeTbd;
      if (input.location !== undefined) next.location = input.location;
      if (input.locationDetails !== undefined) next.locationDetails = input.locationDetails;
      if (input.capacity !== undefined) next.capacity = input.capacity;
      if (input.registrationDeadline !== undefined) {
        next.registrationDeadline = input.registrationDeadline
          ? new Date(input.registrationDeadline).toISOString()
          : null;
      }
      if (input.audienceScope !== undefined) next.audienceScope = input.audienceScope;
      if (input.audienceRoles !== undefined) next.audienceRoles = input.audienceRoles;
      if (input.audienceEmails !== undefined) next.audienceEmails = input.audienceEmails;
      if (input.audienceTeams !== undefined) next.audienceTeams = input.audienceTeams;
      if (input.audienceDepartments !== undefined)
        next.audienceDepartments = input.audienceDepartments;
      next.updatedAt = new Date().toISOString();
      devEventOverrideStore.set(id, next);

      // Aktuellen Stand zurückgeben — Mock-/Created-Basis + Override mergen
      const base = findDevBaseEvent(id);
      if (!base) {
        return c.json({ error: { code: "NOT_FOUND", message: "Event nicht gefunden" } }, 404);
      }
      return c.json({ event: applyOverride(base) });
    }

    const patch: Parameters<typeof updateEvent>[1] = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.description !== undefined) patch.description = input.description;
    if (input.eventType !== undefined) patch.eventType = input.eventType;
    if (input.visibility !== undefined) patch.visibility = input.visibility;
    if (input.startAt === null || input.endAt === null) return c.json(dateRequired, 400);
    if (input.startAt !== undefined) patch.startAt = new Date(input.startAt);
    if (input.endAt !== undefined) patch.endAt = new Date(input.endAt);
    if (input.location !== undefined) patch.location = input.location;
    if (input.capacity !== undefined) patch.capacity = input.capacity;
    const event = await updateEvent(id, patch, actorId, { events, audit });
    return c.json({ event });
  },
);

const duplicateEventSchema = z.object({
  // Optionale Overrides fürs Duplicate — meist nur Datum ändern
  startAt: isoDateSchema.optional(),
  endAt: isoDateSchema.optional(),
  title: z.string().min(1).max(200).optional(),
});

// Event duplizieren — für wiederkehrende Coworking-Wochen, Bereichsevents etc.
// Kopiert NICHT: Teilnehmer, Anmeldungen, Budget, Feedback, Dokumente, Deleted-Flag, ID, CreatedAt.
// Formular, Aufgaben (zurückgesetzt) und Planungsdaten kommen mit (Runde 6, copyEventExtras).
// Neues Event startet immer als "draft" (macht createDevEvent automatisch).
eventRoutes.post(
  "/:id/duplicate",
  requireMexpRole(...WRITE_ROLES),
  zValidator("json", duplicateEventSchema),
  async (c) => {
    const sourceId = c.req.param("id");
    const overrides = c.req.valid("json");
    const actorId = getHubUser(c).id;

    if (!env.DATABASE_URL) {
      const source = findDevBaseEvent(sourceId);
      if (!source) {
        return c.json({ error: { code: "NOT_FOUND", message: "Quell-Event nicht gefunden" } }, 404);
      }
      // Quell-Event + Overrides mergen (kein Deleted-Flag/ID/CreatedAt übernehmen)
      const merged = applyOverride(source) as Record<string, unknown>;
      // Quelle ohne Termin (Runde 7) → Kopie ohne Termin, sofern kein neues Datum kommt
      const startAt = overrides.startAt
        ? new Date(overrides.startAt).toISOString()
        : ((merged.startAt as string | null | undefined) ?? null);
      const endAt = overrides.endAt
        ? new Date(overrides.endAt).toISOString()
        : ((merged.endAt as string | null | undefined) ?? null);
      const title = overrides.title ?? `${merged.title as string} (Kopie)`;
      const event = createDevEvent({
        title,
        description: (merged.description as string) ?? "",
        eventType: (merged.eventType as string) ?? "team",
        visibility: (merged.visibility as string) ?? "internal",
        startAt,
        endAt,
        timeTbd: merged.timeTbd === true,
        location: (merged.location as string | null) ?? null,
        locationDetails: (merged.locationDetails as string | null | undefined) ?? null,
        capacity: (merged.capacity as number | null) ?? null,
        registrationDeadline: (merged.registrationDeadline as string | null | undefined) ?? null,
        ownerId: actorId,
        audienceScope: (merged.audienceScope as string | undefined) ?? "all",
        audienceRoles: (merged.audienceRoles as string[] | undefined) ?? [],
        audienceEmails: (merged.audienceEmails as string[] | undefined) ?? [],
        audienceTeams: (merged.audienceTeams as string[] | undefined) ?? [],
        audienceDepartments: (merged.audienceDepartments as string[] | undefined) ?? [],
      });
      copyEventExtras(sourceId, event.id, actorId);
      return c.json({ event }, 201);
    }

    // Postgres-Pfad: aus getEvent() + createEvent() zusammenbauen — im MVP nicht kritisch
    return c.json(
      { error: { code: "NOT_IMPLEMENTED", message: "Duplizieren nur im Dev-Mode verfügbar" } },
      501,
    );
  },
);

// ICS-Datei für Kalender-Apps (Outlook / Apple Calendar / Google Calendar)
eventRoutes.get("/:id/calendar.ics", async (c) => {
  const id = c.req.param("id");
  let evt: Record<string, unknown> | null = null;

  if (!env.DATABASE_URL) {
    const base = findDevBaseEvent(id);
    if (!base) return c.text("Event nicht gefunden", 404);
    const merged = applyOverride(base) as Record<string, unknown>;
    if ((merged as { _deleted?: boolean })._deleted) {
      return c.text("Event nicht gefunden", 404);
    }
    evt = merged;
  } else {
    const event = await getEvent(id, { events });
    evt = event as unknown as Record<string, unknown>;
  }

  if (!evt) return c.text("Event nicht gefunden", 404);
  // Runde 7: ohne Termin keine Kalenderdatei
  if (!hasDate(evt)) return c.text("Für dieses Event steht noch kein Termin fest", 404);

  const ics = buildIcs({
    id: String(evt.id),
    title: String(evt.title ?? "mEXP Event"),
    description: String(evt.description ?? ""),
    location:
      String(evt.location ?? "") +
      (evt.locationDetails ? `\n\n${String(evt.locationDetails)}` : ""),
    startAt: String(evt.startAt ?? new Date().toISOString()),
    endAt: String(evt.endAt ?? new Date().toISOString()),
    allDay: evt.timeTbd === true,
  });

  c.header("Content-Type", "text/calendar; charset=utf-8");
  c.header("Content-Disposition", `attachment; filename="mexp-${id}.ics"`);
  return c.body(ics);
});

// Kalender-Clients zeigen kein HTML — Formatierung der Event-Beschreibung entfernen
function htmlToPlainText(text: string): string {
  if (!/^\s*<(p|ul|ol)[\s>]/i.test(text)) return text;
  return text
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<\/(p|li)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function icsEscape(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

function icsDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "00000000T000000Z";
  const pad = (n: number) => n.toString().padStart(2, "0");
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

// Ganztags-Datum (YYYYMMDD) aus dem UTC-Datum; plusDays für das exklusive DTEND
function icsDay(iso: string, plusDays = 0): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "00000000";
  d.setUTCDate(d.getUTCDate() + plusDays);
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
}

function buildIcs(input: {
  id: string;
  title: string;
  description: string;
  location: string;
  startAt: string;
  endAt: string;
  allDay: boolean;
}): string {
  const now = icsDate(new Date().toISOString());
  const timing = input.allDay
    ? [`DTSTART;VALUE=DATE:${icsDay(input.startAt)}`, `DTEND;VALUE=DATE:${icsDay(input.endAt, 1)}`]
    : [`DTSTART:${icsDate(input.startAt)}`, `DTEND:${icsDate(input.endAt)}`];
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//mindsquare AG//mEXP//DE",
    "METHOD:PUBLISH",
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    `UID:${input.id}@mexp.mindsquare.de`,
    `DTSTAMP:${now}`,
    ...timing,
    `SUMMARY:${icsEscape(input.title)}`,
    `DESCRIPTION:${icsEscape(htmlToPlainText(input.description))}`,
    `LOCATION:${icsEscape(input.location)}`,
    "STATUS:CONFIRMED",
    "TRANSP:OPAQUE",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}

// Archiv (Spec 2026-11-10-archiv-design.md §1): nur Admin, umkehrbar, idempotent.
// Schreibt ausschließlich das Override-Feld `_archived`, alle anderen Felder bleiben.
function setEventArchived(c: Context, id: string, archived: boolean) {
  if (env.DATABASE_URL) {
    return c.json({ error: { code: "NOT_SUPPORTED", message: "Archiv nur im Datei-Modus." } }, 501);
  }
  const base = findDevBaseEvent(id);
  const current = devEventOverrideStore.get(id) ?? {};
  if (!base || current._deleted === true) {
    return c.json({ error: { code: "NOT_FOUND", message: "Event nicht gefunden" } }, 404);
  }
  devEventOverrideStore.set(id, { ...current, _archived: archived });
  return c.json({
    event: { ...applyOverride(base), archived: isEventArchived(id, { _archived: archived }) },
  });
}

eventRoutes.post("/:id/archive", requireMexpRole("admin"), (c) =>
  setEventArchived(c, c.req.param("id"), true),
);
eventRoutes.post("/:id/unarchive", requireMexpRole("admin"), (c) =>
  setEventArchived(c, c.req.param("id"), false),
);

// Anmeldung manuell schließen / wieder öffnen (Feedback-Runde 4). Das Event bleibt in
// seiner Phase; geschrieben wird nur das Override-Feld `_registrationClosed`.
eventRoutes.put(
  "/:id/registration-closed",
  requireMexpRole(...WRITE_ROLES),
  zValidator("json", z.object({ closed: z.boolean() })),
  (c) => {
    if (env.DATABASE_URL) {
      return c.json(
        { error: { code: "NOT_SUPPORTED", message: "Nur im Datei-Modus verfügbar." } },
        501,
      );
    }
    const id = c.req.param("id");
    const base = findDevBaseEvent(id);
    const current = devEventOverrideStore.get(id) ?? {};
    if (!base || current._deleted === true) {
      return c.json({ error: { code: "NOT_FOUND", message: "Event nicht gefunden" } }, 404);
    }
    const next = { ...current, _registrationClosed: c.req.valid("json").closed };
    devEventOverrideStore.set(id, next);
    return c.json({
      event: {
        ...applyOverride(base),
        archived: isEventArchived(id, next),
        registrationClosed: isRegistrationManuallyClosed(next),
      },
    });
  },
);

// Event "löschen" — nur Admin. Dev-Mode: in Override-Store als hidden markieren.
eventRoutes.delete("/:id", requireMexpRole("admin"), async (c) => {
  const id = c.req.param("id");
  if (!env.DATABASE_URL) {
    const current = devEventOverrideStore.get(id) ?? {};
    devEventOverrideStore.set(id, {
      ...current,
      _deleted: true,
      updatedAt: new Date().toISOString(),
    });
    return c.json({ ok: true });
  }
  return c.json({ error: { code: "NOT_IMPLEMENTED", message: "Delete nur im Dev-Mode" } }, 501);
});

eventRoutes.patch(
  "/:id/status",
  requireMexpRole(...WRITE_ROLES),
  zValidator("json", transitionSchema),
  async (c) => {
    const id = c.req.param("id");
    const { status } = c.req.valid("json");
    const actorId = getHubUser(c).id;

    if (!env.DATABASE_URL) {
      // Dev-Mode: erst prüfen (Existenz, erlaubter Übergang), dann im Override-Store ablegen
      const base = findDevBaseEvent(id);
      if (!base) {
        return c.json({ error: { code: "NOT_FOUND", message: "Event nicht gefunden" } }, 404);
      }
      const currentStatus = applyOverride(base).status;
      // Kaputter Status im Override-Store: als ungültigen Übergang melden statt mit 500 abzustürzen
      if (!isEventStatus(currentStatus)) {
        return c.json(
          {
            error: {
              code: "EVENT_STATUS_TRANSITION_INVALID",
              message: "Aktueller Status des Events ist ungültig.",
            },
          },
          409,
        );
      }
      if (!canTransition(currentStatus, status)) {
        throw new InvalidEventStatusTransitionError(currentStatus, status);
      }
      if (!STATUSES_WITHOUT_DATE.has(status) && !hasDate(applyOverride(base))) {
        return c.json(dateRequired, 400);
      }
      const current = devEventOverrideStore.get(id) ?? {};
      devEventOverrideStore.set(id, {
        ...current,
        status,
        updatedAt: new Date().toISOString(),
      });
      return c.json({ event: applyOverride(base) });
    }

    const event = await transitionEventStatus(id, status, actorId, { events, audit });
    return c.json({ event });
  },
);

eventRoutes.get("/:id/my-participation", async (c) => {
  const id = c.req.param("id");
  const actorIdSession = getHubUser(c).id;
  if (!env.DATABASE_URL) {
    const found = getDevParticipants(id).find((p) => p.userId === actorIdSession);
    // Eigene Antworten mitliefern, damit die Person sie selbst bearbeiten kann
    return c.json({
      participation: found ? { ...found, answers: devAnswerStore.get(found.id) ?? [] } : null,
    });
  }
  const actorId = actorIdSession;
  const participation = await getOwnParticipation(id, actorId, { events, participations });
  return c.json({ participation });
});

// Teilnehmende ändern ihre Angaben selbst über PATCH /:id/my-registration, solange die
// Anmeldung offen ist; danach übernehmen Admin/Werkstudent:innen über
// PATCH /:eventId/participants/:participationId.

// Dev-Mode (file-store — Design-Spec §3.4): Override-Store für Teilnahmen
// (participationId → Patch: status, waitlistPosition, checkedInAt, ...). Analog zu
// devEventOverrideStore — macht Check-in/No-Show/Warteliste-Beförderung persistent,
// auch für die statischen Mock-Teilnehmer:innen (p-001..p-003).
// Persistiert in apps/api/data/participation-overrides.json.
const devParticipationOverrideStore =
  persistentMap<Record<string, unknown>>("participation-overrides");

interface DevParticipantRecord {
  id: string;
  eventId: string;
  userId: string;
  userDisplayName: string;
  userEmail: string;
  status: string;
  waitlistPosition: number | null;
  registeredAt: string;
  checkedInAt: string | null;
  cancelledAt: string | null;
  personalNote?: string | null;
}

function applyParticipationOverride(p: DevParticipantRecord): DevParticipantRecord {
  const ov = devParticipationOverrideStore.get(p.id);
  if (!ov) return p;
  return { ...p, ...ov };
}

function buildStaticParticipants(_eventId: string): DevParticipantRecord[] {
  // Nicht mehr verwendet: Sina hat die statischen Testkandidaten (Anna Becker,
  // Tim Hartmann, Lara Weber) für den Pilot entfernt — echte Teilnehmer werden
  // per POST /api/events/:id/register aus dem Personio-synced User-Store
  // angemeldet. Funktion bleibt leerer Platzhalter falls jemand außerhalb noch
  // darauf verweist.
  return [];
}

// Statische Mock-Teilnehmer:innen + Live-Anmeldungen für ein Event, mit Overrides
// (Check-in/No-Show/Warteliste-Beförderung) gemergt.
function getDevParticipants(eventId: string): DevParticipantRecord[] {
  const live = devLiveParticipantsStore.get(eventId) ?? [];
  const merged: DevParticipantRecord[] = [...buildStaticParticipants(eventId), ...live];
  return merged.map(applyParticipationOverride);
}

// Platz für eine (erneute) Zusage: ist das Event voll, geht es auf die Warteliste.
// Die eigene (ggf. frühere) Anmeldung zählt nicht mit, sonst blockiert sie den eigenen Platz.
function devSeatFor(
  eventId: string,
  userId: string,
): { status: "registered" | "waitlisted"; waitlistPosition: number | null } {
  const others = getDevParticipants(eventId).filter((p) => p.userId !== userId);
  const eventBase = findDevBaseEvent(eventId);
  const eventCapacity = eventBase ? applyOverride(eventBase).capacity : null;
  const occupiedCount = others.filter(
    (p) => p.status === "registered" || p.status === "attended",
  ).length;
  if (typeof eventCapacity !== "number" || eventCapacity <= 0 || occupiedCount < eventCapacity) {
    return { status: "registered", waitlistPosition: null };
  }
  const lastPosition = Math.max(
    0,
    ...others.map((p) => (p.status === "waitlisted" ? (p.waitlistPosition ?? 0) : 0)),
  );
  return { status: "waitlisted", waitlistPosition: lastPosition + 1 };
}

// Nach geänderten Antworten: Zusage ↔ "nicht dabei" anhand der Teilnahme-Frage umstellen.
// Andere Status (abgemeldet, teilgenommen, …) bleiben unberührt.
function devAttendancePatch(
  eventId: string,
  participant: DevParticipantRecord,
  answers: DevAnswer[],
): Record<string, unknown> {
  const declined = declinesAttendance(devFormStore.get(eventId) ?? [], answers);
  const active = participant.status === "registered" || participant.status === "waitlisted";
  if (declined && active) return { status: "declined", waitlistPosition: null };
  if (!declined && participant.status === "declined") {
    return devSeatFor(eventId, participant.userId);
  }
  return {};
}

// Reduzierte Sicht für Nutzer ohne Schreibrolle: Name + Status, keine E-Mail oder
// Notizen (Datenschutz). Antworten nur zu Fragen, die das Event-Team freigegeben hat.
interface PublicParticipant {
  id: string;
  eventId: string;
  userId: string;
  userDisplayName: string;
  status: string;
  waitlistPosition: number | null;
  answers?: DevAnswer[];
}

function toPublicParticipant(p: PublicParticipant): PublicParticipant {
  return {
    id: p.id,
    eventId: p.eventId,
    userId: p.userId,
    userDisplayName: p.userDisplayName,
    status: p.status,
    waitlistPosition: p.waitlistPosition,
    ...(p.answers ? { answers: p.answers } : {}),
  };
}

function publicAnswersFor(eventId: string, participationId: string): DevAnswer[] {
  const publicIds = new Set(
    (devFormStore.get(eventId) ?? [])
      .filter((q) => q.answersPublic && q.type !== "free_text")
      .map((q) => q.id),
  );
  if (publicIds.size === 0) return [];
  // Eigene Angabe bei "Andere" (z. B. eine weitere Stadt) gehört zur Wahl und ist mit freigegeben
  return (devAnswerStore.get(participationId) ?? [])
    .filter((a) => publicIds.has(a.questionId))
    .map((a) => ({
      questionId: a.questionId,
      value: a.value,
      ...(a.otherText ? { otherText: a.otherText } : {}),
    }));
}

eventRoutes.get("/:id/participants", async (c) => {
  const id = c.req.param("id");
  const canManage = resolveMexpRoles(c).some((role) =>
    WRITE_ROLES.includes(role as (typeof WRITE_ROLES)[number]),
  );
  if (!env.DATABASE_URL) {
    const merged = getDevParticipants(id);
    if (!canManage) {
      return c.json({
        participants: merged.map((p) =>
          toPublicParticipant({ ...p, answers: publicAnswersFor(id, p.id) }),
        ),
      });
    }
    // Antworten aus devAnswerStore nachladen
    const withAnswers = merged.map((p) => ({
      ...p,
      answers: devAnswerStore.get(p.id) ?? [],
    }));
    return c.json({ participants: withAnswers });
  }
  const list = await listParticipants(id, { events, participations });
  return c.json({ participants: canManage ? list : list.map(toPublicParticipant) });
});

const addParticipantSchema = z.object({ userId: z.string().min(1) });

// Admin/Manager fügen eine bestimmte Person manuell zu einem Event hinzu (z.B. wenn die
// Anmeldung telefonisch/persönlich reinkam). Getrennt vom Self-Service-Endpoint
// POST /:id/register (der meldet immer den aufrufenden Hub-User selbst an).
eventRoutes.post(
  "/:id/participants",
  requireMexpRole(...WRITE_ROLES),
  zValidator("json", addParticipantSchema),
  async (c) => {
    const eventId = c.req.param("id");
    const { userId: targetUserId } = c.req.valid("json");

    if (!env.DATABASE_URL) {
      const target = mexpUserStore.get(targetUserId);
      if (!target) {
        return c.json(
          { error: { code: "USER_NOT_FOUND", message: `User ${targetUserId} nicht gefunden` } },
          404,
        );
      }

      const existing = devLiveParticipantsStore.get(eventId) ?? [];
      const already = existing.find((p) => p.userId === targetUserId);
      if (already) {
        return c.json({
          ok: true,
          skipped: true,
          message: `${target.displayName ?? targetUserId} ist bereits Teilnehmer`,
        });
      }

      const participationId = `p-${targetUserId.slice(0, 12)}`;
      const registeredAt = new Date().toISOString();
      const participation = {
        id: participationId,
        eventId,
        userId: targetUserId,
        userDisplayName: target.displayName ?? targetUserId,
        userEmail: target.email ?? "—",
        status: "registered" as const,
        waitlistPosition: null,
        registeredAt,
        checkedInAt: null,
        cancelledAt: null,
        personalNote: null,
      };
      devLiveParticipantsStore.set(eventId, [...existing, participation]);

      return c.json({ ok: true, participation }, 201);
    }

    return c.json(
      { error: { code: "NOT_IMPLEMENTED", message: "Nur im Dev-Mode verfügbar" } },
      501,
    );
  },
);

eventRoutes.get("/:id/participants.xlsx", requireMexpRole(...WRITE_ROLES), async (c) => {
  const id = c.req.param("id");
  let title: string;
  let rows: ExportParticipant[];
  let questions: ExportQuestion[] = [];
  if (!env.DATABASE_URL) {
    const base = findDevBaseEvent(id);
    const merged = base ? applyOverride(base) : null;
    title = typeof merged?.title === "string" ? merged.title : id;
    rows = getDevParticipants(id).map((p) => ({ ...p, answers: devAnswerStore.get(p.id) ?? [] }));
    questions = (devFormStore.get(id) ?? []).slice().sort((x, y) => x.order - y.order);
  } else {
    title = (await getEvent(id, { events })).title;
    const list = await listParticipants(id, { events, participations });
    rows = list.map((p) => ({
      userDisplayName: p.userDisplayName,
      userEmail: p.userEmail,
      status: p.status,
      waitlistPosition: p.waitlistPosition,
      registeredAt: p.registeredAt.toISOString(),
      cancelledAt: p.cancelledAt ? p.cancelledAt.toISOString() : null,
    }));
  }
  const buffer = await buildParticipantsWorkbook(title, rows, questions);
  return new Response(buffer, {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="event-${id}-teilnehmer.xlsx"`,
    },
  });
});

eventRoutes.post("/:id/register", async (c) => {
  const id = c.req.param("id");
  const actorId = getHubUser(c).id;
  if (!env.DATABASE_URL) {
    // Anmeldefrist (auch aus dem Anlegen) und manuelles Schließen prüfen
    const block = registrationBlock(id);
    if (block) return c.json({ error: block }, 409);

    // Optional: Antworten + persönliche Notiz lesen
    let answers: DevAnswer[] = [];
    let personalNote: string | null = null;
    try {
      const text = await c.req.text();
      if (text.trim()) {
        const body = JSON.parse(text) as {
          answers?: typeof answers;
          personalNote?: string | null;
        };
        if (Array.isArray(body.answers)) answers = body.answers;
        if (typeof body.personalNote === "string") {
          personalNote = body.personalNote.trim() === "" ? null : body.personalNote.trim();
        }
      }
    } catch {
      // body optional — leerer Body ist OK
    }

    const questions = devFormStore.get(id) ?? [];
    if (questions.length > 0) {
      const validation = validateAnswers(questions, answers);
      if (!validation.ok) {
        return c.json({ error: { code: "INVALID_ANSWERS", message: validation.message } }, 400);
      }
    }

    const participationId = `p-${actorId.slice(0, 8)}`;
    const current = getDevParticipants(id).find((p) => p.userId === actorId);
    if (current && current.status !== "cancelled") {
      return c.json(
        {
          error: {
            code: "ALREADY_REGISTERED",
            message:
              "Du bist bereits angemeldet. Für Änderungen wende dich bitte an das Event-Team.",
          },
        },
        409,
      );
    }
    devAnswerStore.set(participationId, normalizeAnswers(answers, questions));
    // Nach einer Abmeldung neu anmelden: alten Status-Override (cancelled) verwerfen
    devParticipationOverrideStore.delete(participationId);

    // "Nein" bei der Teilnahme-Frage: angemeldet, aber nicht dabei — belegt keinen Platz
    const seat = declinesAttendance(questions, answers)
      ? { status: "declined" as const, waitlistPosition: null }
      : devSeatFor(id, actorId);
    const { status, waitlistPosition } = seat;

    // Display-Name aus Personio-synced User-Store auflösen (falls verfügbar),
    // sonst aus dem Hub-User-Header, sonst Fallback auf hardcoded Dev-Users.
    const hubUser = getHubUser(c);
    const mexpUser = mexpUserStore.get(actorId);
    const DEV_NAMES: Record<string, { name: string; email: string }> = {
      "550e8400-e29b-41d4-a716-446655440000": {
        name: "Sina Strathemann",
        email: "sina.strathemann@mindsquare.de",
      },
      "550e8400-e29b-41d4-a716-446655440001": {
        name: "Max Mustermann",
        email: "max.mustermann@mindsquare.de",
      },
    };
    const profile = mexpUser
      ? { name: mexpUser.displayName ?? actorId, email: mexpUser.email ?? "—" }
      : hubUser.name
        ? { name: hubUser.name, email: hubUser.email ?? "—" }
        : (DEV_NAMES[actorId] ?? { name: "Unbekannt", email: "—" });
    const registeredAt = new Date().toISOString();

    // Live-Eintrag in den Participant-Store (Duplikate vermeiden)
    const existing = devLiveParticipantsStore.get(id) ?? [];
    const filtered = existing.filter((p) => p.userId !== actorId);
    filtered.push({
      id: participationId,
      eventId: id,
      userId: actorId,
      userDisplayName: profile.name,
      userEmail: profile.email,
      status,
      waitlistPosition,
      registeredAt,
      checkedInAt: null,
      cancelledAt: null,
      personalNote,
    });
    devLiveParticipantsStore.set(id, filtered);

    // Runde 8: Bestätigungsmail (Anmeldung / Warteliste / nicht dabei)
    const evtForMail = mergedDevEvent(id);
    if (
      evtForMail &&
      (status === "registered" || status === "waitlisted" || status === "declined")
    ) {
      mailRegistration(
        toMailEvent(evtForMail),
        { email: profile.email, name: profile.name },
        status,
        waitlistPosition,
        icsForEvent(evtForMail),
        actorId,
      );
    }

    return c.json(
      {
        participation: {
          id: participationId,
          eventId: id,
          userId: actorId,
          status,
          waitlistPosition,
          registeredAt,
          checkedInAt: null,
          cancelledAt: null,
        },
        answers,
      },
      201,
    );
  }
  const participation = await registerForEvent({ eventId: id, userId: actorId }, actorId, {
    events,
    participations,
    audit,
  });
  return c.json({ participation }, 201);
});

eventRoutes.post("/:id/withdraw", async (c) => {
  const id = c.req.param("id");
  const actorId = getHubUser(c).id;
  if (!env.DATABASE_URL) {
    // Eintrag bleibt als "cancelled" erhalten, damit das Event-Team die Abmeldung
    // in der Teilnehmerliste (rot markiert) sieht.
    const own = getDevParticipants(id).find((p) => p.userId === actorId);
    if (!own || own.status === "cancelled") {
      return c.json(
        {
          error: { code: "NOT_REGISTERED", message: "Du bist nicht für dieses Event angemeldet." },
        },
        404,
      );
    }
    const patch = {
      status: "cancelled",
      waitlistPosition: null,
      cancelledAt: new Date().toISOString(),
    };
    devParticipationOverrideStore.set(own.id, {
      ...devParticipationOverrideStore.get(own.id),
      ...patch,
    });
    // Runde 8: Abmeldebestätigung
    const evtForMail = mergedDevEvent(id);
    if (evtForMail) {
      mailWithdrawn(
        toMailEvent(evtForMail),
        { email: own.userEmail, name: own.userDisplayName },
        actorId,
      );
    }
    return c.json({ participation: { ...own, ...patch } });
  }
  const participation = await withdrawFromEvent({ eventId: id, userId: actorId }, actorId, {
    events,
    participations,
    audit,
  });
  return c.json({ participation });
});

const selfEditSchema = z.object({
  answers: z
    .array(
      z.object({
        questionId: z.string().min(1),
        value: z.union([z.boolean(), z.string().max(2000), z.array(z.string()), z.null()]),
        otherText: z.string().max(OTHER_TEXT_MAX).nullable().optional(),
      }),
    )
    .default([]),
  personalNote: z.string().max(2000).nullable().optional(),
});

// Teilnehmende ändern Antworten und Notiz ihrer eigenen Anmeldung, solange die
// Anmeldung offen ist. Status und Wartelistenplatz bleiben unverändert.
eventRoutes.patch("/:id/my-registration", zValidator("json", selfEditSchema), async (c) => {
  if (env.DATABASE_URL) {
    return c.json({ error: { code: "NOT_IMPLEMENTED", message: "Dev-only" } }, 501);
  }
  const id = c.req.param("id");
  const actorId = getHubUser(c).id;
  const input = c.req.valid("json");

  const own = getDevParticipants(id).find((p) => p.userId === actorId);
  if (
    !own ||
    (own.status !== "registered" && own.status !== "waitlisted" && own.status !== "declined")
  ) {
    return c.json(
      { error: { code: "NOT_REGISTERED", message: "Du bist nicht für dieses Event angemeldet." } },
      404,
    );
  }

  const base = findDevBaseEvent(id);
  const event = base ? applyOverride(base) : undefined;
  if (event?.status !== "open" || registrationBlock(id)) {
    return c.json(
      {
        error: {
          code: "REGISTRATION_CLOSED",
          message:
            "Die Anmeldung ist geschlossen. Für Änderungen wende dich bitte an das Event-Team.",
        },
      },
      409,
    );
  }

  const questions = devFormStore.get(id) ?? [];
  if (questions.length > 0) {
    const validation = validateAnswers(questions, input.answers);
    if (!validation.ok) {
      return c.json({ error: { code: "INVALID_ANSWERS", message: validation.message } }, 400);
    }
  }
  devAnswerStore.set(own.id, normalizeAnswers(input.answers, questions));

  // Zu- oder Absage über die Teilnahme-Frage geändert → Status mitziehen
  const patch = devAttendancePatch(id, own, input.answers);
  let personalNote = own.personalNote ?? null;
  if (input.personalNote !== undefined) {
    const trimmed = input.personalNote?.trim() ?? "";
    personalNote = trimmed === "" ? null : trimmed;
    patch.personalNote = personalNote;
  }
  if (Object.keys(patch).length > 0) {
    devParticipationOverrideStore.set(own.id, {
      ...devParticipationOverrideStore.get(own.id),
      ...patch,
    });
  }

  return c.json({
    participation: { ...own, ...patch, personalNote, answers: devAnswerStore.get(own.id) ?? [] },
  });
});

eventRoutes.post(
  "/:id/participants/promote-waitlist",
  requireMexpRole(...WRITE_ROLES),
  async (c) => {
    const id = c.req.param("id");
    const actorId = getHubUser(c).id;

    if (!env.DATABASE_URL) {
      const list = getDevParticipants(id);
      const waitlisted = list
        .filter((p) => p.status === "waitlisted")
        .sort((a, b) => (a.waitlistPosition ?? 0) - (b.waitlistPosition ?? 0));
      const next = waitlisted[0];
      if (!next) {
        return c.json(
          { error: { code: "NO_WAITLIST_ENTRY", message: "Keine Personen auf der Warteliste" } },
          404,
        );
      }
      const previousPosition = next.waitlistPosition;
      devParticipationOverrideStore.set(next.id, {
        ...devParticipationOverrideStore.get(next.id),
        status: "registered",
        waitlistPosition: null,
      });
      // Nachrückende Wartelisten-Positionen verschieben
      if (previousPosition !== null) {
        for (const p of list) {
          if (
            p.id !== next.id &&
            p.status === "waitlisted" &&
            (p.waitlistPosition ?? 0) > previousPosition
          ) {
            devParticipationOverrideStore.set(p.id, {
              ...devParticipationOverrideStore.get(p.id),
              waitlistPosition: (p.waitlistPosition ?? 1) - 1,
            });
          }
        }
      }
      const participation = { ...next, status: "registered", waitlistPosition: null };
      // Runde 8: Nachrück-Mail mit Kalenderdatei
      const evtForMail = mergedDevEvent(id);
      if (evtForMail) {
        mailPromoted(
          toMailEvent(evtForMail),
          { email: next.userEmail, name: next.userDisplayName },
          icsForEvent(evtForMail),
          actorId,
        );
      }
      return c.json({ participation });
    }

    const participation = await promoteFromWaitlist(id, actorId, {
      events,
      participations,
      audit,
    });
    return c.json({ participation });
  },
);

const editParticipationSchema = z.object({
  status: z
    .enum(["registered", "waitlisted", "cancelled", "attended", "no_show", "declined"])
    .optional(),
  personalNote: z.string().max(2000).nullable().optional(),
  answers: z
    .array(
      z.object({
        questionId: z.string().min(1),
        value: z.union([z.boolean(), z.string(), z.array(z.string()), z.null()]),
        otherText: z.string().max(OTHER_TEXT_MAX).nullable().optional(),
      }),
    )
    .optional(),
});

// Admin/Werkstudent:innen bearbeiten eine Anmeldung: Status (u. a. Abmeldung
// markieren bzw. zurücknehmen), Notiz und Formularantworten.
eventRoutes.patch(
  "/:eventId/participants/:participationId",
  requireMexpRole(...WRITE_ROLES),
  zValidator("json", editParticipationSchema),
  async (c) => {
    if (env.DATABASE_URL) {
      return c.json({ error: { code: "NOT_IMPLEMENTED", message: "Dev-only" } }, 501);
    }
    const eventId = c.req.param("eventId");
    const participationId = c.req.param("participationId");
    const input = c.req.valid("json");

    const all = getDevParticipants(eventId);
    const participation = all.find((p) => p.id === participationId);
    if (!participation) {
      return c.json(
        { error: { code: "PARTICIPATION_NOT_FOUND", message: "Keine Anmeldung gefunden" } },
        404,
      );
    }

    const patch: Record<string, unknown> = {};
    if (input.status && input.status !== participation.status) {
      patch.status = input.status;
      patch.cancelledAt = input.status === "cancelled" ? new Date().toISOString() : null;
      patch.checkedInAt = input.status === "attended" ? new Date().toISOString() : null;
      patch.waitlistPosition =
        input.status === "waitlisted"
          ? Math.max(
              0,
              ...all.map((p) => (p.status === "waitlisted" ? (p.waitlistPosition ?? 0) : 0)),
            ) + 1
          : null;
    }
    // Ohne ausdrücklichen Status: Antwort auf die Teilnahme-Frage bestimmt Zu-/Absage
    if (input.answers && !input.status) {
      Object.assign(patch, devAttendancePatch(eventId, participation, input.answers));
    }
    if (input.personalNote !== undefined) {
      const trimmed = input.personalNote?.trim() ?? "";
      patch.personalNote = trimmed === "" ? null : trimmed;
    }
    if (Object.keys(patch).length > 0) {
      devParticipationOverrideStore.set(participationId, {
        ...devParticipationOverrideStore.get(participationId),
        ...patch,
      });
    }
    if (input.answers) {
      devAnswerStore.set(
        participationId,
        normalizeAnswers(input.answers, devFormStore.get(eventId) ?? []),
      );
    }

    return c.json({
      participation: {
        ...participation,
        ...patch,
        answers: devAnswerStore.get(participationId) ?? [],
      },
    });
  },
);

eventRoutes.post(
  "/:eventId/participants/:participationId/check-in",
  requireMexpRole(...WRITE_ROLES),
  async (c) => {
    const eventId = c.req.param("eventId");
    const participationId = c.req.param("participationId");
    const actorId = getHubUser(c).id;

    if (!env.DATABASE_URL) {
      const participation = getDevParticipants(eventId).find((p) => p.id === participationId);
      if (!participation) {
        return c.json(
          { error: { code: "PARTICIPATION_NOT_FOUND", message: "Keine Anmeldung gefunden" } },
          404,
        );
      }
      if (participation.status !== "registered") {
        return c.json(
          {
            error: {
              code: "PARTICIPATION_STATUS_INVALID",
              message: `Aktion benötigt Teilnehmer-Status 'registered', aktueller Status ist '${participation.status}'`,
            },
          },
          409,
        );
      }
      const patch = { status: "attended", checkedInAt: new Date().toISOString() };
      devParticipationOverrideStore.set(participationId, {
        ...devParticipationOverrideStore.get(participationId),
        ...patch,
      });
      return c.json({ participation: { ...participation, ...patch } });
    }

    const participation = await checkInParticipant(participationId, actorId, {
      events,
      participations,
      audit,
    });
    return c.json({ participation });
  },
);

eventRoutes.post(
  "/:eventId/participants/:participationId/no-show",
  requireMexpRole(...WRITE_ROLES),
  async (c) => {
    const eventId = c.req.param("eventId");
    const participationId = c.req.param("participationId");
    const actorId = getHubUser(c).id;

    if (!env.DATABASE_URL) {
      const participation = getDevParticipants(eventId).find((p) => p.id === participationId);
      if (!participation) {
        return c.json(
          { error: { code: "PARTICIPATION_NOT_FOUND", message: "Keine Anmeldung gefunden" } },
          404,
        );
      }
      if (participation.status !== "registered") {
        return c.json(
          {
            error: {
              code: "PARTICIPATION_STATUS_INVALID",
              message: `Aktion benötigt Teilnehmer-Status 'registered', aktueller Status ist '${participation.status}'`,
            },
          },
          409,
        );
      }
      const patch = { status: "no_show" };
      devParticipationOverrideStore.set(participationId, {
        ...devParticipationOverrideStore.get(participationId),
        ...patch,
      });
      return c.json({ participation: { ...participation, ...patch } });
    }

    const participation = await markNoShow(participationId, actorId, {
      events,
      participations,
      audit,
    });
    return c.json({ participation });
  },
);

// ─── Runde 8: Nachrichten des Teams an Teilnehmende (Terminupdate, Reminder …) ───
const eventMessageSchema = z.object({
  subject: z.string().trim().min(1).max(200),
  text: z.string().trim().min(1).max(10000),
  audience: z.enum(["registered", "registered_and_waitlist"]).default("registered"),
});

// Protokoll der Mails zu diesem Event (nur Team)
eventRoutes.get("/:id/mails", requireMexpRole(...WRITE_ROLES), (c) =>
  c.json({ mails: listMailLog({ eventId: c.req.param("id"), limit: 100 }), status: mailStatus() }),
);

// Jede Person bekommt eine eigene Mail (keine sichtbaren Mit-Empfänger).
eventRoutes.post(
  "/:id/mails",
  requireMexpRole(...WRITE_ROLES),
  zValidator("json", eventMessageSchema),
  (c) => {
    if (env.DATABASE_URL) {
      return c.json({ error: { code: "NOT_IMPLEMENTED", message: "Nur im Datei-Modus" } }, 501);
    }
    const id = c.req.param("id");
    const evt = mergedDevEvent(id);
    if (!evt || evt._deleted === true) {
      return c.json({ error: { code: "NOT_FOUND", message: "Event nicht gefunden" } }, 404);
    }
    const { subject, text, audience } = c.req.valid("json");
    const statuses =
      audience === "registered_and_waitlist" ? ["registered", "waitlisted"] : ["registered"];
    const recipients = getDevParticipants(id).filter((p) => statuses.includes(p.status));
    if (recipients.length === 0) {
      return c.json(
        { error: { code: "NO_RECIPIENTS", message: "Es gibt keine passenden Teilnehmenden." } },
        400,
      );
    }
    const actorId = getHubUser(c).id;
    const info = toMailEvent(evt);
    const entries = recipients.map((p) =>
      queueMail({
        kind: "event_message",
        to: [p.userEmail],
        ...eventMessageMail(info, subject, text),
        eventId: id,
        triggeredBy: actorId,
      }),
    );
    return c.json({ count: entries.length, status: mailStatus() }, 201);
  },
);
