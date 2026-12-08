import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiFetch, apiUpload, apiUrl } from "../api/client";

interface PendingRestore {
  stagedAt: string;
  backupCreatedAt: string;
  files: number;
}

interface BackupStatus {
  empty: boolean;
  events: number;
  requests: number;
  pending: PendingRestore | null;
}

const fmt = (iso: string) => (iso ? new Date(iso).toLocaleString("de-DE") : "–");

/** Admin-Reiter „Sicherung“: alle Daten herunterladen bzw. in eine leere App einspielen. */
export function BackupPanel() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const key = ["admin", "backup"];
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);

  const q = useQuery({ queryKey: key, queryFn: () => apiFetch<BackupStatus>("/admin/backup") });

  const restoreMut = useMutation({
    mutationFn: (f: File) => {
      const body = new FormData();
      body.append("file", f);
      return apiUpload<PendingRestore & { events: number }>("/admin/backup/restore", body);
    },
    onSuccess: () => {
      setFile(null);
      if (fileRef.current) fileRef.current.value = "";
      qc.invalidateQueries({ queryKey: key });
    },
  });

  const s = q.data;
  return (
    <div style={{ display: "grid", gap: "var(--space-6)" }}>
      <section className="card">
        <h2 className="card-title">{t("backup.downloadTitle")}</h2>
        <p className="muted">{t("backup.downloadIntro")}</p>
        {s && (
          <p className="text-sm">
            {t("backup.currentData", { events: s.events, requests: s.requests })}
          </p>
        )}
        <a className="btn btn-primary btn-sm" href={apiUrl("/admin/backup/download")} download>
          {t("backup.downloadButton")}
        </a>
        <div className="alert alert-info" style={{ marginTop: "var(--space-3)" }}>
          {t("backup.downloadHint")}
        </div>
      </section>

      <section className="card">
        <h2 className="card-title">{t("backup.restoreTitle")}</h2>
        <p className="muted">{t("backup.restoreIntro")}</p>
        {q.error instanceof Error && <div className="alert alert-error">{q.error.message}</div>}

        {s?.pending ? (
          <div className="alert alert-success">
            {t("backup.pending", {
              files: s.pending.files,
              created: fmt(s.pending.backupCreatedAt),
            })}
          </div>
        ) : s && !s.empty ? (
          <div className="alert alert-info">{t("backup.notEmpty")}</div>
        ) : (
          s && (
            <div className="row" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <input
                ref={fileRef}
                type="file"
                accept=".gz,application/gzip"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!file || restoreMut.isPending}
                onClick={() => {
                  if (file && window.confirm(t("backup.confirmRestore"))) restoreMut.mutate(file);
                }}
              >
                {restoreMut.isPending ? t("backup.restoring") : t("backup.restoreButton")}
              </button>
            </div>
          )
        )}
        {restoreMut.error instanceof Error && (
          <div className="alert alert-error" style={{ marginTop: "var(--space-3)" }}>
            {restoreMut.error.message}
          </div>
        )}
      </section>
    </div>
  );
}
