# Runde 8 – Bestätigungen & Mails aus mEXP (Design)

Feedback (25.11.): Wer eine Eventanfrage stellt, soll eine Bestätigung bekommen. Sina: „A bauen, und so weit wie möglich kommen, dass mEXP über Outlook automatisch Mails schickt – Teilnahmebestätigungen, Terminupdates, alles aus dem Tool.“

## Ziele
1. **Bestätigungsbox (A):** Nach dem Absenden einer Eventanfrage eine deutliche Box: „Danke! Deine Eventanfrage ist eingegangen. Jemand aus dem Team Experience Management meldet sich bei dir.“
2. **Mailversand über Microsoft Graph** (Outlook/Exchange Online, App-only `Mail.Send`) aus einem festen Absender-Postfach:
   - Eventanfrage eingegangen → an die anfragende Person
   - Anmeldung bestätigt / auf Warteliste / „nicht dabei“ → an die Person, Bestätigung mit Kalenderdatei (.ics)
   - Abmeldung bestätigt → an die Person
   - Von der Warteliste nachgerückt → an die Person, mit .ics
   - Terminupdate / Reminder / freie Nachricht → vom Team per Button an alle Angemeldeten (optional inkl. Warteliste)
3. **Protokoll:** Jede Mail (gesendet, nicht gesendet, Fehler) landet im Mail-Protokoll (Admin gesamt, Team je Event).

## Sicherheits-/Live-Regeln
- Versand ist **standardmäßig aus**. Admin schaltet „Mailversand aktiv“ bewusst ein; Testmail an sich selbst vorher möglich.
- Ohne Konfiguration (`AZURE_*` + `MAIL_SENDER`) oder bei ausgeschaltetem Versand wird nichts gesendet; das Protokoll zeigt „nicht gesendet“ inkl. Grund.
- Nur Empfänger aus erlaubten Domains (`MAIL_ALLOWED_DOMAINS`, Standard `mindsquare.de`).
- Mailversand blockiert oder verändert nie die eigentliche Aktion (Anmeldung, Anfrage …); Fehler nur im Protokoll.
- Keine Änderung an bestehenden Events/Anmeldungen; nur neue Stores (`mail-settings`, `mail-log`). Keine nachträglichen Mails für alte Anmeldungen.

## Ansätze
- **Microsoft Graph App-only (gewählt):** passt zur vorhandenen Azure-App-Anbindung (SharePoint-Sync nutzt denselben Client-Credentials-Flow); Mails kommen aus einem echten Outlook-Postfach und liegen dort in „Gesendet“. Braucht einmalig IT: App-Registrierung mit `Mail.Send` + Beschränkung auf das Absender-Postfach.
- SMTP-Relay: zusätzlicher Dienst/Passwort, Absender nicht als echtes Postfach nachvollziehbar – verworfen.
- Mails im Namen der angemeldeten Person (delegiert): der Hub reicht keine Microsoft-Tokens durch – nicht möglich.

## Konfiguration (Hub-Umgebungsvariablen)
`AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` (bestehend), neu `MAIL_SENDER` (Absender-Postfach), optional `MAIL_ALLOWED_DOMAINS`, `MEXP_PUBLIC_URL` (für Links in Mails).

## Offen / extern
IT-Einrichtung (siehe docs/mail-integration.md). Mailtexte sind im Code als Vorlagen hinterlegt; Anpassbarkeit durch das Team ist ein späterer Schritt.
