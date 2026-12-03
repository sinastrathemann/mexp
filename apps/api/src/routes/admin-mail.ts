/**
 * Admin: Mailversand (Runde 8) – Status, Ein/Aus-Schalter, Testmail, Protokoll.
 * Versand ist standardmäßig aus; einschalten geht erst, wenn die IT die
 * Microsoft-Graph-Anbindung eingerichtet hat (docs/mail-integration.md).
 */
import { zValidator } from "@hono/zod-validator";
import { getHubUser } from "@mexp/auth";
import { Hono } from "hono";
import { z } from "zod";
import { listMailLog, mailStatus, queueMail, setMailEnabled } from "../mail/mail-service.js";
import { testMail } from "../mail/mail-templates.js";
import { requireMexpRole } from "./_user-resolution.js";

export const adminMailRoutes = new Hono();

adminMailRoutes.get("/", requireMexpRole("admin"), (c) =>
  c.json({ status: mailStatus(), mails: listMailLog({ limit: 200 }) }),
);

adminMailRoutes.put(
  "/",
  requireMexpRole("admin"),
  zValidator("json", z.object({ enabled: z.boolean() })),
  (c) => {
    const { enabled } = c.req.valid("json");
    if (enabled && !mailStatus().configured) {
      return c.json(
        {
          error: {
            code: "MAIL_NOT_CONFIGURED",
            message:
              "Der Mailversand ist noch nicht eingerichtet (Microsoft-Anbindung fehlt). Siehe Anleitung für die IT.",
          },
        },
        400,
      );
    }
    setMailEnabled(enabled, getHubUser(c).id);
    return c.json({ status: mailStatus() });
  },
);

// Testmail an die eigene Adresse – auch bei ausgeschaltetem Versand (zum Ausprobieren)
adminMailRoutes.post("/test", requireMexpRole("admin"), (c) => {
  const user = getHubUser(c);
  const entry = queueMail({
    kind: "test",
    to: [user.email ?? ""],
    ...testMail(user.name ?? null),
    triggeredBy: user.id,
    force: true,
  });
  return c.json({ mail: entry, status: mailStatus() }, 201);
});
