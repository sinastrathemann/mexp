# Integrationen an mEXP anbinden (Coworking-Tool, Budget-Tool)

Leitfaden für alle, die externe Tools an mEXP anbinden. Stand: 2026-12-03.

## 1. Live-Daten: nicht verhandelbar

mEXP läuft produktiv. Alle angelegten Events, Anmeldungen, Antworten, Anfragen und Projektpläne
sind echte Daten im Hub-Volume `appdata-mexp-data`. Ein Image-Rollback setzt **nicht** das Volume zurück.

- Bestehende Datensätze **nie** ändern, löschen, migrieren oder per Backfill nachfüllen.
- Neue Felder **immer optional** anlegen. Beim Lesen bekommen sie einen Standardwert (`?? null`),
  gespeichert wird erst, wenn jemand sie aktiv setzt. Muster: `EventTask.startDate` / `priority` / `info`
  in `apps/api/src/project-plan/model.ts`.
- Daten aus Integrationen möglichst in einem **eigenen Store** ablegen (neuer `persistentMap("<name>")`),
  verknüpft über die Event-ID, statt bestehende Event-Datensätze zu erweitern.
- Keine Testdaten in der Live-Instanz. Getestet wird in der Hub-App **„mEXP Test“**
  (eigenes, leeres Volume, z. B. `appdata-mexp-test-data`).
- Kein Schritt darf `appdata-mexp-data` in der Test-App einhängen.

## 2. Wie ein Tool mEXP erreicht

mEXP ist eine Managed App im Agent Hub und **nur über den Hub erreichbar**. Die Identität kommt
ausschließlich aus den `X-MSQ-*`-Headern (`packages/auth/src/hub-middleware.ts`); ohne
`X-MSQ-User-Id` antwortet mEXP mit 401.

Für maschinelle Aufrufe (ohne Person):

1. Das Tool bekommt eine eigene Entra-App-Registrierung (Client-Credentials). Das Secret legt
   Hub-Team/IT an und übergibt es direkt an die Tool-Verantwortliche, nie im Klartext per Chat/Mail.
2. In der mEXP-App im Hub, Reiter **„Technische Aufrufer“**, wird die Client-ID eingetragen
   (zuerst in „mEXP Test“, erst nach erfolgreichem Test in Live).
3. Der Hub reicht den Aufruf mit der Rolle **`AppHub.Service`** in `X-MSQ-Roles` durch.

### Achtung: automatische Registrierung

`resolveMexpRoles()` in `apps/api/src/routes/_user-resolution.ts` legt **jeden unbekannten Aufrufer
automatisch als `participant` im Nutzer-Store an**. Ein technischer Aufrufer würde dort als
„Person“ in der Nutzerverwaltung landen, in den Live-Daten.

Deshalb gilt für Integrations-Routen:

- Eigener Router, z. B. `/api/integrations/v1/...`, der **vor** jeder Rollenauflösung prüft,
  dass `X-MSQ-Roles` die Rolle `AppHub.Service` enthält, und sonst 403 liefert.
- In diesen Routen **nie** `resolveMexpRoles()` oder `requireMexpRole()` aufrufen.
- Zusätzlich die erlaubte Client-ID (`X-MSQ-User-Id` des Service) per Env-Variable festlegen
  (z. B. `INTEGRATION_COWORKING_CLIENT_ID`), damit nur dieses Tool die Coworking-Routen nutzen darf.
- Umgekehrt: Personen-Routen sollen `AppHub.Service`-Aufrufer ablehnen.
- Minimal-Rechte: nur die Felder lesen, die gebraucht werden; nur in den eigenen Integrations-Store schreiben.

## 3. Coworking-Tool: vereinbarter Ablauf

- **Richtung mEXP → Coworking:** Das Coworking-Tool pollt alle paar Minuten (Verzögerung ok).
  mEXP ruft das Tool nie aktiv auf. Felder grob: Titel, Datum, Ort, Verantwortliche,
  Kennzeichen „Coworking nötig“ (neues, optionales Feld; konkreter Feldvorschlag folgt).
- **Richtung Coworking → mEXP:** Recherchestand (Anfragen raus, Angebote eingeholt) und am Ende der
  gewählte Space, sichtbar im Projektplan des Events.
- Neu angelegtes Event mit Coworking-Bedarf führt im Tool automatisch zu einer offenen Recherche.
- Team-Regel: Recherchen werden im Coworking-Tool gepflegt und abgehakt, sonst stimmt der Projektplan nicht.

Das Budget-Tool hängt ebenfalls direkt an mEXP, nach demselben Muster.

## 4. Wo was im Code liegt

| Thema | Datei |
|---|---|
| Events (angelegte Events, Overrides) | `apps/api/src/routes/events.ts` (`created-events`, `event-overrides`) |
| Event oder Projekt | `isProject()` in `apps/api/src/project-plan/model.ts` |
| Projektplan: Aufgaben, Metadaten | `apps/api/src/project-plan/model.ts` (`event-tasks`, `event-plan-meta`) |
| Budget | `apps/api/src/routes/budget.ts` |
| Nutzer & mEXP-Rollen | `apps/api/src/routes/_user-resolution.ts` |
| Hub-Auth | `packages/auth/src/hub-middleware.ts` |
| Persistenz (JSON-Dateien im Volume) | `apps/api/src/dev-persistence.ts` |
| Router-Registrierung | `apps/api/src/index.ts` |

Neue Routen brauchen Tests in `apps/api/tests/` (Vitest). Gute Vorlage: `apps/api/tests/mail-flows.test.ts`.

## 5. Arbeiten und Deployen

- Repo nur auf mindCode (`sina.strathemann/mexp`), GitHub wird nicht mehr genutzt.
- Vor jedem Push: `pnpm typecheck`, `pnpm test`, geänderte Dateien mit
  `npx biome format --write <dateien>` formatieren. Lokal meldet `pnpm lint` wegen CRLF viel Rauschen,
  die CI (LF) bricht aber bei echten Formatfehlern ab.
- Image lokal bauen und pushen: siehe `docs/runbook.md` § Deploy.
- **Im Hub nach dem Push: „Update prüfen“ UND „Update anwenden“** klicken, dann Strg+F5.
  Nur „prüfen“ lässt das alte Image weiterlaufen.
- Zuerst in „mEXP Test“ deployen und testen, dann Live.
- Jede Änderung in `CHANGELOG.md` eintragen.
