import { useTranslation } from "react-i18next";
import type { MailLogDto } from "./mail-types";

const STATUS_BADGE: Record<string, string> = {
  sent: "badge-success",
  queued: "badge-muted",
  failed: "badge-danger",
  disabled: "badge-muted",
  not_configured: "badge-muted",
  no_recipients: "badge-muted",
};

/** Protokoll versendeter (bzw. nicht versendeter) Mails – Admin gesamt, Team je Event. */
export function MailLogTable({ mails }: { mails: MailLogDto[] }) {
  const { t, i18n } = useTranslation();
  if (mails.length === 0) return <p className="muted">{t("mail.logEmpty")}</p>;
  const locale = i18n.language === "de" ? "de-DE" : "en-GB";
  return (
    <div style={{ overflowX: "auto" }}>
      <table className="table">
        <thead>
          <tr>
            <th>{t("mail.colDate")}</th>
            <th>{t("mail.colKind")}</th>
            <th>{t("mail.colTo")}</th>
            <th>{t("mail.colSubject")}</th>
            <th>{t("mail.colStatus")}</th>
          </tr>
        </thead>
        <tbody>
          {mails.map((m) => (
            <tr key={m.id}>
              <td className="text-sm muted" style={{ whiteSpace: "nowrap" }}>
                {new Date(m.createdAt).toLocaleString(locale, {
                  dateStyle: "short",
                  timeStyle: "short",
                })}
              </td>
              <td className="text-sm">{t(`mail.kind.${m.kind}`, { defaultValue: m.kind })}</td>
              <td className="text-sm">{m.to.join(", ")}</td>
              <td className="text-sm">{m.subject}</td>
              <td>
                <span
                  className={`badge ${STATUS_BADGE[m.status] ?? "badge-muted"}`}
                  title={m.error ?? undefined}
                >
                  {t(`mail.status.${m.status}`)}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
