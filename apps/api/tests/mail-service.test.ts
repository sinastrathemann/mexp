import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

// Runde 8: Mailversand über Microsoft Graph – Schalter, Protokoll, Domain-Filter.
process.env.MEXP_DATA_DIR = mkdtempSync(join(tmpdir(), "mexp-mail-"));

const { GraphMailer } = await import("../src/mail/graph-mailer.js");
const mail = await import("../src/mail/mail-service.js");

interface Sent {
  to: string[];
  subject: string;
}

function fakeMailer() {
  const sent: Sent[] = [];
  return {
    sent,
    mailer: {
      async send(m: { to: string[]; subject: string }) {
        sent.push({ to: m.to, subject: m.subject });
      },
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("Mail-Service", () => {
  beforeEach(() => {
    mail.mailLogStore.clear();
    mail.mailSettingsStore.clear();
    mail.setMailerForTests(null);
  });

  it("ohne Konfiguration: nichts senden, Protokoll 'not_configured'", async () => {
    mail.queueMail({ kind: "test", to: ["a@mindsquare.de"], subject: "Hallo", html: "<p>x</p>" });
    await flush();
    const [entry] = mail.listMailLog();
    expect(entry).toMatchObject({ status: "not_configured", subject: "Hallo" });
  });

  it("konfiguriert, aber ausgeschaltet: nicht senden, Protokoll 'disabled'", async () => {
    const f = fakeMailer();
    mail.setMailerForTests(f.mailer);
    mail.queueMail({ kind: "test", to: ["a@mindsquare.de"], subject: "Hallo", html: "x" });
    await flush();
    expect(f.sent).toHaveLength(0);
    expect(mail.listMailLog()[0]?.status).toBe("disabled");
  });

  it("eingeschaltet: senden und 'sent' protokollieren", async () => {
    const f = fakeMailer();
    mail.setMailerForTests(f.mailer);
    mail.setMailEnabled(true, "admin");
    mail.queueMail({ kind: "test", to: ["a@mindsquare.de"], subject: "Hallo", html: "x" });
    await flush();
    expect(f.sent).toEqual([{ to: ["a@mindsquare.de"], subject: "Hallo" }]);
    expect(mail.listMailLog()[0]?.status).toBe("sent");
  });

  it("fremde Domains und leere Adressen werden ausgefiltert", async () => {
    const f = fakeMailer();
    mail.setMailerForTests(f.mailer);
    mail.setMailEnabled(true, "admin");
    mail.queueMail({
      kind: "test",
      to: ["a@mindsquare.de", "x@gmail.com", "—", "B@MINDSQUARE.DE"],
      subject: "Hallo",
      html: "x",
    });
    await flush();
    expect(f.sent[0]?.to).toEqual(["a@mindsquare.de", "b@mindsquare.de"]);
  });

  it("keine gültigen Empfänger: 'no_recipients', nichts gesendet", async () => {
    const f = fakeMailer();
    mail.setMailerForTests(f.mailer);
    mail.setMailEnabled(true, "admin");
    mail.queueMail({ kind: "test", to: ["x@gmail.com"], subject: "Hallo", html: "x" });
    await flush();
    expect(f.sent).toHaveLength(0);
    expect(mail.listMailLog()[0]?.status).toBe("no_recipients");
  });

  it("Fehler beim Senden: 'failed' mit Meldung, wirft nicht", async () => {
    mail.setMailerForTests({
      async send() {
        throw new Error("Graph 403");
      },
    });
    mail.setMailEnabled(true, "admin");
    expect(() =>
      mail.queueMail({ kind: "test", to: ["a@mindsquare.de"], subject: "Hallo", html: "x" }),
    ).not.toThrow();
    await flush();
    await flush();
    expect(mail.listMailLog()[0]).toMatchObject({ status: "failed", error: "Graph 403" });
  });

  it("force (Testmail) sendet auch bei ausgeschaltetem Versand", async () => {
    const f = fakeMailer();
    mail.setMailerForTests(f.mailer);
    mail.queueMail({
      kind: "test",
      to: ["a@mindsquare.de"],
      subject: "Test",
      html: "x",
      force: true,
    });
    await flush();
    expect(f.sent).toHaveLength(1);
  });

  it("Protokoll je Event filterbar, neueste zuerst", async () => {
    mail.queueMail({
      kind: "test",
      to: ["a@mindsquare.de"],
      subject: "1",
      html: "x",
      eventId: "e1",
    });
    await new Promise((r) => setTimeout(r, 5));
    mail.queueMail({
      kind: "test",
      to: ["a@mindsquare.de"],
      subject: "2",
      html: "x",
      eventId: "e1",
    });
    mail.queueMail({
      kind: "test",
      to: ["a@mindsquare.de"],
      subject: "3",
      html: "x",
      eventId: "e2",
    });
    await flush();
    expect(mail.listMailLog({ eventId: "e1" }).map((e) => e.subject)).toEqual(["2", "1"]);
  });
});

describe("GraphMailer", () => {
  it("holt Token und ruft sendMail am Absender-Postfach auf", async () => {
    const calls: { url: string; body: string }[] = [];
    const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? "") });
      if (String(url).includes("login.microsoftonline.com")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), {
          status: 200,
        });
      }
      return new Response(null, { status: 202 });
    };
    const m = new GraphMailer("tenant", "client", "secret", "experience@mindsquare.de", fakeFetch);
    await m.send({
      to: ["a@mindsquare.de"],
      subject: "Hallo",
      html: "<p>x</p>",
      attachments: [
        { name: "event.ics", contentType: "text/calendar", content: "BEGIN:VCALENDAR" },
      ],
    });
    expect(calls[1]?.url).toBe(
      "https://graph.microsoft.com/v1.0/users/experience%40mindsquare.de/sendMail",
    );
    const body = JSON.parse(calls[1]?.body ?? "{}");
    expect(body.message.subject).toBe("Hallo");
    expect(body.message.toRecipients).toEqual([{ emailAddress: { address: "a@mindsquare.de" } }]);
    expect(body.message.attachments[0]).toMatchObject({
      "@odata.type": "#microsoft.graph.fileAttachment",
      name: "event.ics",
      contentBytes: Buffer.from("BEGIN:VCALENDAR").toString("base64"),
    });
  });

  it("meldet Graph-Fehler mit Status", async () => {
    const fakeFetch = async (url: string | URL | Request) =>
      String(url).includes("login")
        ? new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 })
        : new Response("Access denied", { status: 403 });
    const m = new GraphMailer("t", "c", "s", "x@mindsquare.de", fakeFetch);
    await expect(m.send({ to: ["a@mindsquare.de"], subject: "x", html: "x" })).rejects.toThrow(
      /403/,
    );
  });
});
