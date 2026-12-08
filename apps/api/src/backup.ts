/**
 * Sicherung & Wiederherstellung des kompletten Datenordners ($MEXP_DATA_DIR).
 *
 * Anlass: Umzug der Live-App vom Sandbox Hub auf den Internal Hub (08.12.) – die
 * Daten liegen nur im Hub-Volume, es gibt sonst kein Backup.
 *
 * Format: gzip-komprimiertes JSON { format, version, createdAt, files[] }, jede Datei
 * mit Pfad (relativ zum Datenordner), Inhalt (base64) und SHA-256-Prüfsumme.
 *
 * Wiederherstellen geht in zwei Schritten, weil alle Stores (persistentMap) ihre
 * Datei nur beim Prozessstart lesen:
 *   1. stageRestore(): Dateien nach <data>/.restore-pending/ schreiben, zuletzt
 *      die Fertig-Markierung READY.json.
 *   2. applyPendingRestore() beim nächsten Start (restore-on-start.ts), bevor ein
 *      Store geladen wird: bisherige Daten nach <data>/.pre-restore-<Zeit>/
 *      verschieben (nichts wird gelöscht), dann die Sicherung einsetzen.
 * Ordner mit Punkt am Anfang sind intern und kommen nie in eine Sicherung.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export const BACKUP_FORMAT = "mexp-backup";
export const BACKUP_VERSION = 1;
const PENDING_DIR = ".restore-pending";
const READY_FILE = "READY.json";

export interface BackupFile {
  path: string;
  data: Buffer;
}

export interface PendingRestore {
  stagedAt: string;
  backupCreatedAt: string;
  files: number;
}

export function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

// Nur einfache relative Pfade: Segmente aus Buchstaben, Ziffern, . _ -; kein "..", kein Punkt-Ordner
const SAFE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
function isSafePath(p: string): boolean {
  const parts = p.split("/");
  return parts.length > 0 && parts.every((s) => SAFE_SEGMENT.test(s) && s !== "..");
}

function listFiles(root: string, rel = ""): string[] {
  const dir = rel ? join(root, rel) : root;
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith(".")) continue; // interne Ordner/Dateien
    const relPath = rel ? `${rel}/${name}` : name;
    const st = statSync(join(root, relPath));
    if (st.isDirectory()) out.push(...listFiles(root, relPath));
    else if (st.isFile()) out.push(relPath);
  }
  return out;
}

/** Komplette Sicherung des Datenordners als .json.gz-Puffer. */
export function createBackup(dataDir: string): Buffer {
  const files = listFiles(dataDir).map((path) => {
    const data = readFileSync(join(dataDir, path));
    return { path, base64: data.toString("base64"), sha256: sha256(data) };
  });
  const payload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    appVersion: process.env.APP_VERSION ?? "dev",
    files,
  };
  return gzipSync(JSON.stringify(payload));
}

export class BackupError extends Error {}

/** Liest und prüft eine Sicherung. Wirft BackupError bei jedem Problem. */
export function parseBackup(buf: Buffer): BackupFile[] {
  return readBackup(buf).files;
}

function readBackup(buf: Buffer): { createdAt: string; files: BackupFile[] } {
  let json: unknown;
  try {
    json = JSON.parse(gunzipSync(buf).toString("utf-8"));
  } catch {
    throw new BackupError("Die Datei ist keine mEXP-Sicherung (nicht lesbar).");
  }
  const j = json as {
    format?: unknown;
    version?: unknown;
    createdAt?: unknown;
    files?: unknown;
  };
  if (j.format !== BACKUP_FORMAT || !Array.isArray(j.files)) {
    throw new BackupError("Die Datei ist keine mEXP-Sicherung.");
  }
  if (j.version !== BACKUP_VERSION) {
    throw new BackupError(`Unbekannte Sicherungs-Version ${String(j.version)}.`);
  }
  const seen = new Set<string>();
  const files = j.files.map((raw) => {
    const f = raw as { path?: unknown; base64?: unknown; sha256?: unknown };
    if (typeof f.path !== "string" || !isSafePath(f.path)) {
      throw new BackupError(`Ungültiger Pfad in der Sicherung: ${String(f.path)}`);
    }
    if (seen.has(f.path)) throw new BackupError(`Pfad doppelt in der Sicherung: ${f.path}`);
    seen.add(f.path);
    if (typeof f.base64 !== "string" || typeof f.sha256 !== "string") {
      throw new BackupError(`Datei unvollständig in der Sicherung: ${f.path}`);
    }
    const data = Buffer.from(f.base64, "base64");
    if (sha256(data) !== f.sha256) {
      throw new BackupError(`Prüfsumme stimmt nicht: ${f.path}`);
    }
    return { path: f.path, data };
  });
  return { createdAt: typeof j.createdAt === "string" ? j.createdAt : "", files };
}

/** Wie viele Einträge hat eine persistentMap-Datei (Array von [key, value])? */
export function countEntries(dataDir: string, name: string): number {
  const file = join(dataDir, `${name}.json`);
  if (!existsSync(file)) return 0;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

/** Leer = keine angelegten Events und keine Event-Anfragen (Nutzer dürfen schon existieren). */
export function isInstanceEmpty(dataDir: string): boolean {
  return (
    countEntries(dataDir, "created-events") === 0 && countEntries(dataDir, "event-requests") === 0
  );
}

/** Schreibt die Sicherung in den Vormerk-Ordner; wirksam erst nach Neustart. */
export function stageRestore(
  dataDir: string,
  files: BackupFile[],
  backupCreatedAt = "",
): PendingRestore {
  const pending = join(dataDir, PENDING_DIR);
  rmSync(pending, { recursive: true, force: true });
  mkdirSync(pending, { recursive: true });
  for (const f of files) {
    const target = join(pending, ...f.path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.data);
  }
  const info: PendingRestore = {
    stagedAt: new Date().toISOString(),
    backupCreatedAt,
    files: files.length,
  };
  // Fertig-Markierung zuletzt: ohne sie wird beim Start nichts angewendet
  writeFileSync(join(pending, `.${READY_FILE}`), JSON.stringify(info));
  return info;
}

export function pendingRestore(dataDir: string): PendingRestore | null {
  const ready = join(dataDir, PENDING_DIR, `.${READY_FILE}`);
  if (!existsSync(ready)) return null;
  try {
    return JSON.parse(readFileSync(ready, "utf-8")) as PendingRestore;
  } catch {
    return null;
  }
}

/**
 * Beim Start aufrufen, bevor ein Store geladen wird. Verschiebt die bisherigen
 * Daten nach .pre-restore-<Zeit>/ und setzt die vorgemerkte Sicherung ein.
 */
export function applyPendingRestore(dataDir: string): PendingRestore | null {
  const info = pendingRestore(dataDir);
  if (!info) return null;
  const pending = join(dataDir, PENDING_DIR);
  const keep = join(dataDir, `.pre-restore-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(keep, { recursive: true });
  for (const name of readdirSync(dataDir)) {
    if (name.startsWith(".")) continue;
    renameSync(join(dataDir, name), join(keep, name));
  }
  for (const name of readdirSync(pending)) {
    if (name.startsWith(".")) continue;
    renameSync(join(pending, name), join(dataDir, name));
  }
  rmSync(pending, { recursive: true, force: true });
  return info;
}

/** Für die Routen: Sicherung prüfen und vormerken. */
export function readAndStage(dataDir: string, buf: Buffer): PendingRestore & { events: number } {
  const { createdAt, files } = readBackup(buf);
  const events = files.find((f) => f.path === "created-events.json");
  let eventCount = 0;
  if (events) {
    try {
      const parsed = JSON.parse(events.data.toString("utf-8"));
      eventCount = Array.isArray(parsed) ? parsed.length : 0;
    } catch {
      eventCount = 0;
    }
  }
  return { ...stageRestore(dataDir, files, createdAt), events: eventCount };
}
