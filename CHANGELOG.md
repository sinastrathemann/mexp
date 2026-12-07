# Changelog

Alle nennenswerten Änderungen an mEXP. Format: [Keep a Changelog](https://keepachangelog.com/de/1.1.0/), SemVer.

## [Unreleased]

### Added
- mEXP als App aufs iPhone: in Safari „Teilen → Zum Home-Bildschirm“ legt ein mEXP-Icon an, die App öffnet im Vollbild (Web-App-Manifest, Apple-Icons).
- Handy-Ansicht: Kopfleiste mit Menü-Button statt Seitenleiste; Event-Seite mit umbrechenden Buttons und Feldnamen über den Werten; Eingabefelder ohne automatisches Hineinzoomen.
- Eventanfrage: deutliche Bestätigung nach dem Absenden („Danke! … Jemand aus dem Team Experience Management meldet sich bei dir.“).
- Mailversand über Microsoft 365 (Graph, festes Absender-Postfach): Eingangsbestätigung Eventanfrage, Anmelde-/Wartelisten-/„nicht dabei“-/Abmeldebestätigung, Nachrücken (mit Kalenderdatei), Team-Nachrichten an Teilnehmende (Vorlagen Terminupdate/Reminder). Standardmäßig aus; Admin-Reiter „Mails“ mit Einrichtungsstand, Schalter, Testmail und Protokoll. Einrichtung durch die IT: docs/mail-integration.md.
- Event ohne Termin anlegen (z. B. während einer Terminumfrage): Datum leer lassen → „Termin offen“. Solche Events bleiben Entwurf, bis ein Termin eingetragen ist; keine Kalenderdatei; in der Eventliste ganz oben.
- Termin-Eingabe: Datum und Uhrzeit getrennt, Uhrzeit optional (leer = „Uhrzeit folgt“, ohne Endzeit 2 Stunden). Die Checkbox „Uhrzeit steht noch nicht fest“ entfällt, eingegebene Daten gehen nicht mehr verloren.
- EXM-Notiz und Aufgaben-Infos wachsen mit dem Text mit.
- Aufgaben: aufklappbares Feld „Infos“ je Aufgabe (wie die OneNote-Spalte) für Hinweise, Textbausteine und Zwischenstände; in Aufgaben-Vorlagen vorausfüllbar, wird beim Anwenden und beim Duplizieren übernommen. Bestandsaufgaben bleiben unverändert (Infos leer).
- Feedback-Link kopieren (oben im Event-Kopf und im Feedback-Bereich), sobald das Event läuft oder abgeschlossen ist; der Link springt direkt zum Feedback.
- Teilnehmerliste: eigener Scrollbereich mit immer sichtbarem seitlichem Scrollbalken; Kopfzeile und Name bleiben beim Scrollen stehen (kleine Bildschirme).
- Dokumente: echte Dateien vom Rechner hochladen, auch mehrere auf einmal (Auswahl oder Drag & Drop, max. 25 MB je Datei); Klick auf den Namen öffnet bzw. lädt die Datei. Ablage im Hub-Volume (kein Backup, SharePoint folgt). Ältere Einträge ohne Datei zeigen „keine Datei“.
- Anmelde-Formular: Folgefragen („Nur anzeigen, wenn …“) klappen für Teilnehmende erst bei passender Antwort auf; Antworten auf zugeklappte Fragen werden nicht gespeichert.
- Event duplizieren: übernimmt Inhalte, Zielgruppe, Formular, Planungsdaten und Aufgaben (offen, ohne Datum); neues Datum im Dialog, Kopie startet als Entwurf.
- Eventtypen „Top-Management-Zirkel“ und „Management-Zirkel“.
- Aufgaben: optionales „ab“-Datum (Erledigen ab) zusätzlich zum „bis“-Datum; noch nicht fällige Aufgaben werden blass angezeigt.
- Archiv für Events: Admins archivieren und stellen wieder her; Eventliste mit Umschalter „Aktiv / Archiv“; OneNote-Termine liegen standardmäßig im Archiv; Dashboard zählt archivierte Events nicht.
- Persönliche Postfächer für Eventanfragen: Eingang (Admin) → Weiterleiten → „Mein Postfach“; Admins sehen „Alle Postfächer“ und das Archiv. Event anlegen archiviert die Anfrage.
- Anmelde-Formular: Häkchen „Teilnahme-Frage“ bei Ja/Nein-Fragen (bei „Bist du dabei?“ automatisch). Wer „Nein“ antwortet, steht in einer eigenen Liste „Nicht dabei“, zählt nicht als Teilnehmer:in und belegt keinen Platz; Änderung der Antwort stellt den Status um.
- Anmelde-Formular: Häkchen „Antworten für alle sichtbar“ pro Frage. Die Antwort steht dann in der Teilnehmerliste in Klammern hinter dem Namen, z. B. „Anna (Hamburg)“, inklusive eigener Angabe bei „Andere“ (Freitext-Fragen bleiben intern). Wer „Nein“ bei der Teilnahme-Frage sagt, muss die übrigen Fragen nicht mehr beantworten.
- Phase 0 Setup: Monorepo-Struktur (pnpm workspaces, apps/api + apps/web + packages/*)
- Basis-Tooling: TypeScript strict, Biome, Vitest
- CLAUDE.md mit Projekt-Kontext und Architektur-Regeln
- Config-Gerüst: agent.yaml, auth.yaml, llm.yaml, mcp.json
- Docker-Setup: multi-stage Dockerfile, docker-compose (Postgres, Redis, API, nginx)
- Dokumentations-Gerüst: architecture.md, api.md, data-classification.md, runbook.md
- Specs-Gerüst (Mermaid) für workflows / sequences / states / domain
- i18n (DE/EN) im Web mit react-i18next
- Projektplan auf der Event-Detailseite (Team-Rollen): Phasen-Leiste, Aufgaben-Checkliste mit Verantwortlichen, Fälligkeit und Links, Tools-Kasten, Kennzahlen.
- Aufgaben-Vorlagen je Blueprint; werden beim Anlegen eines Events übernommen.
- Admin-Reiter „Tools“ für zentrale Links (vorbelegt: Coworking-Copilot; der Budget-Control-Agent hat seinen eigenen Kasten und erscheint nicht doppelt).
- Events mit offener Uhrzeit („Uhrzeit steht noch nicht fest“): nur Datum, Anzeige „Uhrzeit folgt“, Kalenderdatei als Ganztagstermin.
- Anmelde-Formular: leere Fragen anlegen („Eigene Frage“) und Auswahl „Andere“ mit Freitext bei Einfach-/Mehrfachauswahl.
- Teilnehmende können ihre Angaben ändern, solange die Anmeldung offen ist (`PATCH /events/:id/my-registration`).
- Anmeldefenster zeigt Datum, Ort und Beschreibung des Events.
- Event-Beschreibung mit Formatierung: fett, kursiv, unterstrichen, Textfarbe (Orange/Blau/Rot), Stichpunkte und nummerierte Listen mit Einrücken (Tab/Umschalt+Tab). Aus Word/Outlook kopierte Listen bleiben erhalten; Kalenderdatei bekommt reinen Text.

### Changed
- Eventanfragen weiterleiten dürfen nur noch Admins. Team-Rollen sehen nur eigene und ihnen zugewiesene Anfragen.
- Anmeldefenster: gekürzte Event-Beschreibung zeigt Formatierung schon vor „Mehr anzeigen“; leere Absätze bleiben in der Anzeige erhalten.
- Ja/Nein-Fragen im Anmeldefenster zeigen „Ja“ / „Nein“ statt „Ja, bin dabei“.
- Anmelde-Formular: Hinweis „Frage hat keinen Text“ erscheint erst, wenn die neue Frage verlassen wurde, nicht schon direkt nach dem Hinzufügen.
- Beschreibungsfeld beim Anlegen/Bearbeiten von Events ist größer und wächst mit dem Text.
- Anmeldefenster erscheint immer mittig im sichtbaren Bereich (vorher teils oberhalb, man musste hochscrollen).
- Budget-Bereich auf der Event-Seite durch Link zum Budget-Control-Agent ersetzt (keine Doppelerfassung).
- Werkstudent:innen können Vorlagen in der Oberfläche bearbeiten.
- Statuswechsel: Backend erlaubt jetzt dieselben Übergänge wie die Oberfläche (inkl. Reaktivieren abgesagter Events); im Datei-Modus wird der Übergang jetzt geprüft.
