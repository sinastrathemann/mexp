/**
 * Muss in index.ts direkt nach bootstrap.js importiert werden – vor allen Routen,
 * weil die Stores (persistentMap) ihre Dateien beim Import lesen.
 * Setzt eine über die Verwaltung vorgemerkte Sicherung ein (siehe backup.ts).
 */
import { rootLogger } from "@mexp/shared";
import { applyPendingRestore } from "./backup.js";
import { dataDirPath } from "./dev-persistence.js";

const log = rootLogger.child({ module: "restore-on-start" });

try {
  const applied = applyPendingRestore(dataDirPath());
  if (applied) {
    log.warn(
      { files: applied.files, backupCreatedAt: applied.backupCreatedAt },
      "Sicherung eingespielt – bisherige Daten liegen in .pre-restore-*",
    );
  }
} catch (err) {
  log.error({ err }, "Sicherung konnte beim Start nicht eingespielt werden");
}
