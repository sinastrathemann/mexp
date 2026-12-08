import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { hubAuthMiddleware } from "@mexp/auth";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";

// Sicherung & Wiederherstellung (Umzug auf den Internal Hub, 08.12.)
const DATA = mkdtempSync(join(tmpdir(), "mexp-backup-routes-"));
process.env.MEXP_DATA_DIR = DATA;
process.env.AUTH_MODE = "hub";
Reflect.deleteProperty(process.env, "DATABASE_URL");

const backup = await import("../src/backup.js");
const { mexpUserStore } = await import("../src/routes/_user-resolution.js");
const { adminBackupRoutes } = await import("../src/routes/admin-backup.js");
const { errorHandler } = await import("../src/error-handler.js");

function freshDir(prefix = "mexp-backup-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function fillLiveLike(dir: string) {
  writeFileSync(join(dir, "created-events.json"), JSON.stringify([["evt-1", { title: "Padel" }]]));
  writeFileSync(join(dir, "event-requests.json"), "[]");
  mkdirSync(join(dir, "documents"));
  writeFileSync(
    join(dir, "documents", "11111111-1111-1111-1111-111111111111"),
    Buffer.from([0, 1, 2, 255]),
  );
  // interne Ordner dürfen nie in eine Sicherung
  mkdirSync(join(dir, ".pre-restore-2026-01-01"));
  writeFileSync(join(dir, ".pre-restore-2026-01-01", "alt.json"), "[]");
}

describe("Sicherung erstellen und lesen", () => {
  it("enthält alle Dateien inkl. Dokumente, aber keine internen Ordner", () => {
    const dir = freshDir();
    fillLiveLike(dir);
    const files = backup.parseBackup(backup.createBackup(dir));
    expect(files.map((f) => f.path).sort()).toEqual([
      "created-events.json",
      "documents/11111111-1111-1111-1111-111111111111",
      "event-requests.json",
    ]);
    const doc = files.find((f) => f.path.startsWith("documents/"));
    expect([...(doc?.data ?? [])]).toEqual([0, 1, 2, 255]);
  });

  it("lehnt veränderte Dateien ab (Prüfsumme)", () => {
    const dir = freshDir();
    fillLiveLike(dir);
    const json = JSON.parse(gunzipSync(backup.createBackup(dir)).toString("utf-8"));
    json.files[0].base64 = Buffer.from("manipuliert").toString("base64");
    expect(() => backup.parseBackup(gzipSync(JSON.stringify(json)))).toThrow(/Prüfsumme/);
  });

  it("lehnt Pfade außerhalb des Datenordners ab", () => {
    const data = Buffer.from("x");
    const evil = {
      format: "mexp-backup",
      version: 1,
      createdAt: new Date().toISOString(),
      files: [
        { path: "../etc/passwd", base64: data.toString("base64"), sha256: backup.sha256(data) },
      ],
    };
    expect(() => backup.parseBackup(gzipSync(JSON.stringify(evil)))).toThrow(/Pfad/);
  });

  it("lehnt fremde Dateien ab", () => {
    expect(() => backup.parseBackup(Buffer.from("kein gzip"))).toThrow();
    expect(() => backup.parseBackup(gzipSync(JSON.stringify({ format: "anders" })))).toThrow(
      /keine mEXP-Sicherung/,
    );
  });
});

describe("Leere Instanz erkennen", () => {
  it("leer ohne Events und Anfragen, auch wenn schon Nutzer angelegt sind", () => {
    const dir = freshDir();
    expect(backup.isInstanceEmpty(dir)).toBe(true);
    writeFileSync(join(dir, "mexp-users.json"), JSON.stringify([["u1", {}]]));
    writeFileSync(join(dir, "created-events.json"), "[]");
    expect(backup.isInstanceEmpty(dir)).toBe(true);
  });

  it("nicht leer, sobald es ein Event oder eine Anfrage gibt", () => {
    const dir = freshDir();
    fillLiveLike(dir);
    expect(backup.isInstanceEmpty(dir)).toBe(false);
    const dir2 = freshDir();
    writeFileSync(join(dir2, "event-requests.json"), JSON.stringify([["r1", {}]]));
    expect(backup.isInstanceEmpty(dir2)).toBe(false);
  });
});

describe("Wiederherstellung beim Start", () => {
  it("vorgemerkte Sicherung ersetzt die Daten, alte Daten bleiben als Kopie", () => {
    const source = freshDir();
    fillLiveLike(source);
    const files = backup.parseBackup(backup.createBackup(source));

    const target = freshDir();
    writeFileSync(join(target, "mexp-users.json"), JSON.stringify([["admin", {}]]));
    backup.stageRestore(target, files);
    expect(backup.pendingRestore(target)?.files).toBe(3);
    // vor dem Neustart ist noch nichts verändert
    expect(existsSync(join(target, "created-events.json"))).toBe(false);

    const result = backup.applyPendingRestore(target);
    expect(result?.files).toBe(3);
    expect(readFileSync(join(target, "created-events.json"), "utf-8")).toContain("Padel");
    expect(existsSync(join(target, "documents", "11111111-1111-1111-1111-111111111111"))).toBe(
      true,
    );
    expect(existsSync(join(target, "mexp-users.json"))).toBe(false);
    expect(backup.pendingRestore(target)).toBeNull();

    const kept = readdirSync(target).filter((n) => n.startsWith(".pre-restore-"));
    expect(kept).toHaveLength(1);
    expect(existsSync(join(target, kept[0] as string, "mexp-users.json"))).toBe(true);
  });

  it("ohne vorgemerkte Sicherung passiert nichts", () => {
    const dir = freshDir();
    fillLiveLike(dir);
    expect(backup.applyPendingRestore(dir)).toBeNull();
    expect(readFileSync(join(dir, "created-events.json"), "utf-8")).toContain("Padel");
  });

  it("halb geschriebene Vormerkung (ohne Fertig-Markierung) wird ignoriert", () => {
    const dir = freshDir();
    fillLiveLike(dir);
    mkdirSync(join(dir, ".restore-pending"));
    writeFileSync(join(dir, ".restore-pending", "created-events.json"), "[]");
    expect(backup.applyPendingRestore(dir)).toBeNull();
    expect(readFileSync(join(dir, "created-events.json"), "utf-8")).toContain("Padel");
  });
});

describe("Admin-Routen Sicherung", () => {
  function app() {
    const a = new Hono();
    a.onError(errorHandler);
    a.use("*", hubAuthMiddleware());
    a.route("/api/admin/backup", adminBackupRoutes);
    return a;
  }

  function asUser(id: string, roles: string[]) {
    const now = new Date().toISOString();
    mexpUserStore.set(id, {
      id,
      email: `${id}@mindsquare.de`,
      displayName: `Name ${id}`,
      roles,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    return { "X-MSQ-User-Id": id, "X-MSQ-User-Email": `${id}@mindsquare.de` };
  }

  function uploadBackup(headers: Record<string, string>, data: Buffer) {
    const body = new FormData();
    body.append("file", new File([new Uint8Array(data)], "sicherung.json.gz"));
    return app().request("/api/admin/backup/restore", { method: "POST", headers, body });
  }

  beforeEach(() => {
    mexpUserStore.clear();
    rmSync(join(DATA, ".restore-pending"), { recursive: true, force: true });
    for (const name of ["created-events.json", "event-requests.json"]) {
      writeFileSync(join(DATA, name), "[]");
    }
  });

  it("nur Admins dürfen sichern", async () => {
    const res = await app().request("/api/admin/backup/download", {
      headers: asUser("eo", ["event_office"]),
    });
    expect(res.status).toBe(403);
  });

  it("Admin lädt eine lesbare Sicherung herunter", async () => {
    writeFileSync(join(DATA, "created-events.json"), JSON.stringify([["evt-9", { title: "X" }]]));
    const res = await app().request("/api/admin/backup/download", {
      headers: asUser("adm", ["admin"]),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/mexp-sicherung-.*\.json\.gz/);
    const files = backup.parseBackup(Buffer.from(await res.arrayBuffer()));
    expect(files.some((f) => f.path === "created-events.json")).toBe(true);
  });

  it("Einspielen in eine App mit Events wird abgelehnt", async () => {
    writeFileSync(join(DATA, "created-events.json"), JSON.stringify([["evt-9", { title: "X" }]]));
    const src = freshDir();
    fillLiveLike(src);
    const res = await uploadBackup(asUser("adm", ["admin"]), backup.createBackup(src));
    expect(res.status).toBe(409);
    expect(backup.pendingRestore(DATA)).toBeNull();
  });

  it("Einspielen in eine leere App wird für den Neustart vorgemerkt", async () => {
    const src = freshDir();
    fillLiveLike(src);
    const res = await uploadBackup(asUser("adm", ["admin"]), backup.createBackup(src));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { files: number; events: number };
    expect(body).toMatchObject({ files: 3, events: 1 });
    expect(backup.pendingRestore(DATA)?.files).toBe(3);

    const status = await app().request("/api/admin/backup", { headers: asUser("adm", ["admin"]) });
    const s = (await status.json()) as { empty: boolean; pending: { files: number } | null };
    expect(s.pending?.files).toBe(3);
  });

  it("kaputte Datei gibt einen verständlichen Fehler", async () => {
    const res = await uploadBackup(asUser("adm", ["admin"]), Buffer.from("Quatsch"));
    expect(res.status).toBe(400);
  });
});
