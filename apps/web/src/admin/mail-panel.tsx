import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { apiFetch } from "../api/client";
import { MailLogTable } from "../mail/mail-log-table";
import type { MailLogDto, MailStatusDto } from "../mail/mail-types";

/** Admin-Reiter „Mails“ (Runde 8): Einrichtungsstand, Ein/Aus, Testmail, Protokoll. */
export function MailPanel() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const key = ["admin", "mail"];
  const q = useQuery({
    queryKey: key,
    queryFn: () => apiFetch<{ status: MailStatusDto; mails: MailLogDto[] }>("/admin/mail"),
    refetchInterval: 15_000,
  });
  const toggleMut = useMutation({
    mutationFn: (enabled: boolean) =>
      apiFetch("/admin/mail", { method: "PUT", body: JSON.stringify({ enabled }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
  });
  const testMut = useMutation({
    mutationFn: () => apiFetch("/admin/mail/test", { method: "POST" }),
    onSuccess: () => {
      // Versand läuft im Hintergrund – kurz danach neu laden
      window.setTimeout(() => qc.invalidateQueries({ queryKey: key }), 1500);
      qc.invalidateQueries({ queryKey: key });
    },
  });

  const s = q.data?.status;
  return (
    <div>
      <section className="card">
        <h2 className="card-title">{t("mail.adminTitle")}</h2>
        <p className="muted">{t("mail.adminIntro")}</p>
        {q.error instanceof Error && <div className="alert alert-error">{q.error.message}</div>}
        {s && (
          <div style={{ display: "grid", gap: "var(--space-2)", marginTop: "var(--space-3)" }}>
            <div>
              <strong>{t("mail.setupLabel")}:</strong>{" "}
              {s.configured ? (
                <span className="badge badge-success">{t("mail.setupDone")}</span>
              ) : (
                <span className="badge badge-danger">{t("mail.setupMissing")}</span>
              )}
              {s.sender && (
                <span className="muted"> · {t("mail.sender", { sender: s.sender })}</span>
              )}
            </div>
            {!s.configured && <div className="alert alert-info">{t("mail.setupHint")}</div>}
            <label className="row" style={{ gap: 8, alignItems: "center" }}>
              <input
                type="checkbox"
                checked={s.enabled}
                disabled={toggleMut.isPending || (!s.configured && !s.enabled)}
                onChange={(e) => {
                  const on = e.target.checked;
                  if (on && !window.confirm(t("mail.confirmEnable"))) return;
                  toggleMut.mutate(on);
                }}
              />
              <span>
                <strong>{t("mail.enabledLabel")}</strong>{" "}
                <span className="muted">
                  {s.enabled ? t("mail.enabledOn") : t("mail.enabledOff")}
                </span>
              </span>
            </label>
            <p className="muted text-sm" style={{ margin: 0 }}>
              {t("mail.domains", { domains: s.allowedDomains.join(", ") })}
            </p>
            <div>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                disabled={testMut.isPending}
                onClick={() => testMut.mutate()}
              >
                {t("mail.testButton")}
              </button>
            </div>
            {toggleMut.error instanceof Error && (
              <div className="alert alert-error">{toggleMut.error.message}</div>
            )}
          </div>
        )}
      </section>
      <section className="card">
        <h2 className="card-title">{t("mail.logTitle")}</h2>
        <MailLogTable mails={q.data?.mails ?? []} />
      </section>
    </div>
  );
}
