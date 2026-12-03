import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubAuthMiddleware } from "@mexp/auth";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";

// Runde 8: Mails werden bei Anmeldung, Abmeldung, Nachrücken, Anfrage und Team-Nachricht
// ausgelöst – ohne Konfiguration nur protokolliert, mit Testmailer wirklich „gesendet“.
process.env.MEXP_DATA_DIR = mkdtempSync(join(tmpdir(), "mexp-mail-flows-"));
process.env.AUTH_MODE = "hub";
Reflect.deleteProperty(process.env, "DATABASE_URL");

const { mexpUserStore } = await import("../src/routes/_user-resolution.js");
const { eventRoutes, devEventOverrideStore, devCreatedEventsStore } = await import(
  "../src/routes/events.js"
);
const { eventRequestRoutes } = await import("../src/routes/event-requests.js");
const { adminMailRoutes } = await import("../src/routes/admin-mail.js");
const { devLiveParticipantsStore, devFormStore } = await import(
  "../src/routes/registration-form.js"
);
const mail = await import("../src/mail/mail-service.js");
const { errorHandler } = await import("../src/error-handler.js");

function app() {
  const a = new Hono();
  a.onError(errorHandler);
  a.use("*", hubAuthMiddleware());
  a.route("/api/events", eventRoutes);
  a.route("/api/event-requests", eventRequestRoutes);
  a.route("/api/admin/mail", adminMailRoutes);
  return a;
}

function asUser(id: string, roles: string[] = ["employee"]) {
  const now = new Date().toISOString();
  mexpUserStore.set(id, {
    id,
    email: `${id}@mindsquare.de`,
    displayName: `Vorname ${id}`,
    roles,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  });
  return {
    "X-MSQ-User-Id": id,
    "X-MSQ-User-Email": `${id}@mindsquare.de`,
    "Content-Type": "application/json",
  };
}

const EVT = "evt-mail";
const flush = () => new Promise((r) => setTimeout(r, 0));

function register(user: string) {
  return app().request(`/api/events/${EVT}/register`, {
    method: "POST",
    headers: asUser(user),
    body: JSON.stringify({ answers: [], personalNote: null }),
  });
}

describe("Mail-Abläufe (Runde 8)", () => {
  const sent: { to: string[]; subject: string; attachments?: unknown[] }[] = [];
  beforeEach(() => {
    mexpUserStore.clear();
    devEventOverrideStore.clear();
    devCreatedEventsStore.clear();
    devLiveParticipantsStore.clear();
    devFormStore.clear();
    mail.mailLogStore.clear();
    mail.mailSettingsStore.clear();
    sent.length = 0;
    mail.setMailerForTests(null);
    devCreatedEventsStore.set(EVT, {
      id: EVT,
      title: "Weihnachtsfeier",
      status: "open",
      capacity: 1,
      startAt: "2026-12-11T17:00:00.000Z",
      endAt: "2026-12-11T23:00:00.000Z",
      location: "Bielefeld",
    });
  });

  const useTestMailer = () => {
    mail.setMailerForTests({
      async send(m) {
        sent.push(m);
      },
    });
    mail.setMailEnabled(true, "admin");
  };

  it("ohne Einrichtung: Anmeldung klappt, Mail nur protokolliert", async () => {
    expect((await register("anna")).status).toBe(201);
    const [entry] = mail.listMailLog({ eventId: EVT });
    expect(entry).toMatchObject({
      kind: "registration_confirmed",
      status: "not_configured",
      to: ["anna@mindsquare.de"],
    });
  });

  it("Anmeldung → Bestätigung mit Kalenderdatei; Voll → Warteliste-Mail", async () => {
    useTestMailer();
    await register("anna");
    await register("ben");
    await flush();
    expect(sent.map((m) => m.subject)).toEqual([
      "Anmeldebestätigung: Weihnachtsfeier",
      "Warteliste: Weihnachtsfeier",
    ]);
    expect(sent[0]?.attachments).toHaveLength(1);
  });

  it("Abmeldung und Nachrücken lösen Mails aus", async () => {
    useTestMailer();
    await register("anna");
    await register("ben");
    await app().request(`/api/events/${EVT}/withdraw`, {
      method: "POST",
      headers: asUser("anna"),
    });
    await app().request(`/api/events/${EVT}/participants/promote-waitlist`, {
      method: "POST",
      headers: asUser("exm", ["event_office"]),
    });
    await flush();
    expect(sent.map((m) => m.subject)).toContain("Abmeldung bestätigt: Weihnachtsfeier");
    expect(sent.find((m) => m.subject.startsWith("Du bist nachgerückt"))?.to).toEqual([
      "ben@mindsquare.de",
    ]);
  });

  it("Eventanfrage → Eingangsbestätigung", async () => {
    useTestMailer();
    const res = await app().request("/api/event-requests", {
      method: "POST",
      headers: asUser("vanessa"),
      body: JSON.stringify({
        category: "Teamevent",
        categoryDetails: "",
        participantCount: 12,
        participantList: "",
        partnersInvited: false,
        dateFixed: false,
        fixedDate: null,
        hasCalendarBlocker: false,
        proposedDates: "Januar",
        wholeWeekend: false,
        occasion: "Projektabschluss",
        contactIsRequester: true,
        contactName: "",
        destination: "",
        activity: "",
        suggestionsWanted: true,
        coworking: false,
        notes: "",
      }),
    });
    expect(res.status).toBe(201);
    await flush();
    expect(sent[0]).toMatchObject({
      to: ["vanessa@mindsquare.de"],
      subject: "Deine Eventanfrage ist eingegangen: Teamevent",
    });
  });

  it("Team-Nachricht: eine Mail je angemeldeter Person, Mitarbeitende dürfen nicht", async () => {
    useTestMailer();
    devCreatedEventsStore.set(EVT, { ...devCreatedEventsStore.get(EVT), capacity: null });
    await register("anna");
    await register("ben");
    await flush();
    sent.length = 0;
    const body = JSON.stringify({ subject: "Terminupdate", text: "Wir starten um 18 Uhr." });
    const denied = await app().request(`/api/events/${EVT}/mails`, {
      method: "POST",
      headers: asUser("anna"),
      body,
    });
    expect(denied.status).toBe(403);
    const res = await app().request(`/api/events/${EVT}/mails`, {
      method: "POST",
      headers: asUser("exm", ["event_office"]),
      body,
    });
    expect(res.status).toBe(201);
    await flush();
    expect(sent.map((m) => m.to[0]).sort()).toEqual(["anna@mindsquare.de", "ben@mindsquare.de"]);
  });

  it("Admin: einschalten ohne Einrichtung abgelehnt, Testmail wird protokolliert", async () => {
    const admin = asUser("sina", ["admin"]);
    const put = await app().request("/api/admin/mail", {
      method: "PUT",
      headers: admin,
      body: JSON.stringify({ enabled: true }),
    });
    expect(put.status).toBe(400);
    const test = await app().request("/api/admin/mail/test", { method: "POST", headers: admin });
    expect(test.status).toBe(201);
    const get = await app().request("/api/admin/mail", { headers: admin });
    const data = (await get.json()) as { status: { configured: boolean }; mails: unknown[] };
    expect(data.status.configured).toBe(false);
    expect(data.mails).toHaveLength(1);
  });
});
