/**
 * Admin: Sicherung herunterladen / in eine leere App einspielen (Umzug Internal Hub, 08.12.).
 * Einspielen wird nur vorgemerkt und greift beim nächsten Neustart der App
 * (siehe backup.ts). Nur Admins; jede Aktion wird protokolliert (ohne Inhalte).
 */
import { getHubUser } from "@mexp/auth";
import { rootLogger } from "@mexp/shared";
import { Hono } from "hono";
import {
  BackupError,
  countEntries,
  createBackup,
  isInstanceEmpty,
  pendingRestore,
  readAndStage,
} from "../backup.js";
import { dataDirPath } from "../dev-persistence.js";
import { requireMexpRole } from "./_user-resolution.js";

const log = rootLogger.child({ module: "admin-backup" });

export const adminBackupRoutes = new Hono();

adminBackupRoutes.get("/", requireMexpRole("admin"), (c) => {
  const dir = dataDirPath();
  return c.json({
    empty: isInstanceEmpty(dir),
    events: countEntries(dir, "created-events"),
    requests: countEntries(dir, "event-requests"),
    pending: pendingRestore(dir),
  });
});

adminBackupRoutes.get("/download", requireMexpRole("admin"), (c) => {
  const buf = createBackup(dataDirPath());
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  log.info({ by: getHubUser(c).id, bytes: buf.length }, "Sicherung heruntergeladen");
  c.header("Content-Type", "application/gzip");
  c.header("Content-Disposition", `attachment; filename="mexp-sicherung-${stamp}.json.gz"`);
  c.header("Cache-Control", "no-store");
  return c.body(new Uint8Array(buf));
});

adminBackupRoutes.post("/restore", requireMexpRole("admin"), async (c) => {
  const dir = dataDirPath();
  if (!isInstanceEmpty(dir)) {
    return c.json(
      {
        error: {
          code: "NOT_EMPTY",
          message:
            "In dieser App gibt es schon Events oder Anfragen. Eine Sicherung lässt sich nur in eine leere App einspielen.",
        },
      },
      409,
    );
  }
  const form = await c.req.parseBody();
  const file = form["file"];
  if (!(file instanceof File)) {
    return c.json({ error: { code: "NO_FILE", message: "Keine Datei ausgewählt." } }, 400);
  }
  try {
    const result = readAndStage(dir, Buffer.from(await file.arrayBuffer()));
    log.info(
      { by: getHubUser(c).id, files: result.files, events: result.events },
      "Sicherung zum Einspielen vorgemerkt",
    );
    return c.json(result);
  } catch (err) {
    if (err instanceof BackupError) {
      return c.json({ error: { code: "INVALID_BACKUP", message: err.message } }, 400);
    }
    throw err;
  }
});
