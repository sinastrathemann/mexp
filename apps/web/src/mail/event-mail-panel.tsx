import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { apiFetch } from "../api/client";
import { AutoGrowTextarea } from "../components/auto-grow-textarea";
import { formatEventDate } from "../events/event-date";
import type { EventDto } from "../events/types";
import { MailLogTable } from "./mail-log-table";
import { type MailLogDto, type MailStatusDto, mailsActive } from "./mail-types";

type Template = "update" | "reminder" | "free";
type Audience = "registered" | "registered_and_waitlist";

function templateText(tpl: Template, event: EventDto, lang: string) {
  const when = formatEventDate(event.startAt, event.timeTbd, lang);
  const where = event.location ? `\nOrt: ${event.location}` : "";
  if (tpl === "update") {
    return {
      subject: `Terminupdate: ${event.title}`,
      text: `Hallo zusammen,\n\nhier ein kurzes Update zu „${event.title}“:\n\nTermin: ${when}${where}\n\nWir freuen uns immer über eure Verlinkungen bei Instagram. Danke, dass ihr uns so fleißig in euren Stories markiert!\n\nBitte meldet euch, wenn ihr doch nicht teilnehmen könnt.`,
    };
  }
  if (tpl === "reminder") {
    return {
      subject: `Erinnerung: ${event.title}`,
      text: `Hallo zusammen,\n\nnur eine kurze Erinnerung: Bald ist es so weit – „${event.title}“.\n\nTermin: ${when}${where}\n\nFalls ihr doch nicht dabei sein könnt, meldet euch bitte in mEXP ab. Wir freuen uns auf euch!`,
    };
  }
  return { subject: event.title, text: "" };
}

/** Event-Seite (Runde 8): Mails an Teilnehmende + Protokoll der Mails zu diesem Event. */
export function EventMailPanel({ event }: { event: EventDto }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const key = ["events", event.id, "mails"];
  const q = useQuery({
    queryKey: key,
    queryFn: () =>
      apiFetch<{ mails: MailLogDto[]; status: MailStatusDto }>(`/events/${event.id}/mails`),
  });
  const [open, setOpen] = useState(false);
  const [tpl, setTpl] = useState<Template>("update");
  const [audience, setAudience] = useState<Audience>("registered");
  const [draft, setDraft] = useState(() => templateText("update", event, i18n.language));
  const [result, setResult] = useState<number | null>(null);

  const sendMut = useMutation({
    mutationFn: () =>
      apiFetch<{ count: number }>(`/events/${event.id}/mails`, {
        method: "POST",
        body: JSON.stringify({ ...draft, audience }),
      }),
    onSuccess: ({ count }) => {
      setResult(count);
      setOpen(false);
      qc.invalidateQueries({ queryKey: key });
      window.setTimeout(() => qc.invalidateQueries({ queryKey: key }), 2000);
    },
  });

  const active = mailsActive(q.data?.status);
  const chooseTemplate = (next: Template) => {
    setTpl(next);
    setDraft(templateText(next, event, i18n.language));
  };

  return (
    <section className="card">
      <div className="row" style={{ justifyContent: "space-between", gap: "var(--space-2)" }}>
        <h2 className="card-title">{t("mail.eventTitle")}</h2>
        {!open && (
          <button
            type="button"
            className="btn btn-outline btn-sm"
            onClick={() => {
              setResult(null);
              sendMut.reset();
              setOpen(true);
            }}
          >
            ✉ {t("mail.compose")}
          </button>
        )}
      </div>
      <p className="muted text-sm">{t("mail.eventIntro")}</p>
      {q.data && !active && <div className="alert alert-warning">{t("mail.notActive")}</div>}
      {result !== null && (
        <div className="alert alert-success">
          {active
            ? t("mail.sentCount", { count: result })
            : t("mail.loggedCount", { count: result })}
        </div>
      )}

      {open && (
        <form
          className="card-flat"
          style={{ display: "grid", gap: "var(--space-2)", marginTop: "var(--space-3)" }}
          onSubmit={(e) => {
            e.preventDefault();
            if (window.confirm(t("mail.confirmSend"))) sendMut.mutate();
          }}
        >
          <div className="row" style={{ gap: "var(--space-2)" }}>
            <label className="field" style={{ flex: 1 }}>
              <span className="label">{t("mail.template")}</span>
              <select
                className="select"
                value={tpl}
                onChange={(e) => chooseTemplate(e.target.value as Template)}
              >
                <option value="update">{t("mail.tplUpdate")}</option>
                <option value="reminder">{t("mail.tplReminder")}</option>
                <option value="free">{t("mail.tplFree")}</option>
              </select>
            </label>
            <label className="field" style={{ flex: 1 }}>
              <span className="label">{t("mail.audience")}</span>
              <select
                className="select"
                value={audience}
                onChange={(e) => setAudience(e.target.value as Audience)}
              >
                <option value="registered">{t("mail.audienceRegistered")}</option>
                <option value="registered_and_waitlist">{t("mail.audienceWithWaitlist")}</option>
              </select>
            </label>
          </div>
          <label className="field">
            <span className="label">{t("mail.subject")}</span>
            <input
              className="input"
              required
              maxLength={200}
              value={draft.subject}
              onChange={(e) => setDraft({ ...draft, subject: e.target.value })}
            />
          </label>
          <div className="field">
            <label className="label" htmlFor={`mail-text-${event.id}`}>
              {t("mail.text")}
            </label>
            <AutoGrowTextarea
              id={`mail-text-${event.id}`}
              className="textarea"
              required
              rows={8}
              maxRows={30}
              maxLength={10000}
              value={draft.text}
              onChange={(e) => setDraft({ ...draft, text: e.target.value })}
            />
            <p className="help-text">{t("mail.textHint")}</p>
          </div>
          {sendMut.error instanceof Error && (
            <div className="alert alert-error">{sendMut.error.message}</div>
          )}
          <div className="row" style={{ gap: "var(--space-2)" }}>
            <button type="submit" className="btn btn-primary btn-sm" disabled={sendMut.isPending}>
              {active ? t("mail.send") : t("mail.sendLogged")}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(false)}>
              {t("projectPlan.cancel")}
            </button>
          </div>
        </form>
      )}

      <h3 style={{ marginTop: "var(--space-4)", fontSize: "1rem" }}>{t("mail.logTitleEvent")}</h3>
      <MailLogTable mails={q.data?.mails ?? []} />
    </section>
  );
}
