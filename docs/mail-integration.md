# Mailversand aus mEXP über Microsoft 365 – Einrichtung durch die IT

**Ziel:** mEXP (läuft im mindsquare Agent Hub) verschickt automatisch Mails aus **einem festen Outlook-Postfach**:
Eingangsbestätigung für Eventanfragen, Anmelde-/Wartelisten-/Abmeldebestätigungen (mit Kalenderdatei), „nachgerückt“-Mails sowie Terminupdates/Reminder, die das Event-Team in mEXP schreibt.

Technik: Microsoft Graph `POST /users/{Absender}/sendMail`, App-only (Client-Credentials). Die Mails liegen danach im Ordner „Gesendete Elemente“ des Absender-Postfachs.

Der Code ist fertig und getestet. Es fehlen nur die folgenden Einstellungen in Entra ID, Exchange und im Hub.

## 1. Absender-Postfach

- Freigegebenes Postfach anlegen, z. B. **`experience@mindsquare.de`** (Name nach Absprache mit dem Team Experience Management). Ein freigegebenes Postfach braucht keine Lizenz.
- Antworten auf die Mails landen in diesem Postfach. Das EXM-Team sollte darauf Zugriff bekommen.

## 2. App-Registrierung in Entra ID

1. Entra Admin Center → **App-Registrierungen** → **Neue Registrierung**, Name z. B. `mEXP – Mailversand`, nur dieses Verzeichnis (Single Tenant), keine Redirect-URI.
2. **API-Berechtigungen** → Berechtigung hinzufügen → **Microsoft Graph** → **Anwendungsberechtigungen** → **`Mail.Send`** → **Administratorzustimmung erteilen**.
3. **Zertifikate & Geheimnisse** → neuer geheimer Clientschlüssel (Laufzeit nach IT-Richtlinie, Ablaufdatum notieren).
4. Notieren: **Verzeichnis-ID (Tenant ID)**, **Anwendungs-ID (Client ID)**, **Geheimniswert**.

> Falls es für mEXP schon eine App-Registrierung gibt (für den SharePoint-Abgleich, `Sites.Read.All`), kann `Mail.Send` dort ergänzt werden. mEXP nutzt für beides dieselben Werte `AZURE_*`.

## 3. Wichtig: Berechtigung auf das Absender-Postfach beschränken

`Mail.Send` als Anwendungsberechtigung erlaubt sonst das Senden **als jedes Postfach** im Tenant. Deshalb auf das Absender-Postfach beschränken, entweder mit **RBAC for Applications** in Exchange Online (empfohlen) oder mit einer Application Access Policy:

```powershell
Connect-ExchangeOnline
# Gruppe mit dem Absender-Postfach (mail-enabled security group)
New-DistributionGroup -Name "mEXP-Mailversand" -Type Security -Members experience@mindsquare.de
New-ApplicationAccessPolicy -AppId <Client-ID> -PolicyScopeGroupId "mEXP-Mailversand" `
  -AccessRight RestrictAccess -Description "mEXP darf nur als experience@ senden"
# Prüfen (sollte Granted / Denied liefern):
Test-ApplicationAccessPolicy -Identity experience@mindsquare.de -AppId <Client-ID>
Test-ApplicationAccessPolicy -Identity jemand.anderes@mindsquare.de -AppId <Client-ID>
```

## 4. Werte im Agent Hub hinterlegen (App „mindsquare Experience Plattform“)

| Variable | Wert |
|---|---|
| `AZURE_TENANT_ID` | Verzeichnis-ID |
| `AZURE_CLIENT_ID` | Anwendungs-ID |
| `AZURE_CLIENT_SECRET` | Geheimniswert (als Secret) |
| `MAIL_SENDER` | `experience@mindsquare.de` |
| `MEXP_PUBLIC_URL` | öffentliche Adresse von mEXP, z. B. `https://apps.msr2.de/mexp` (für die Buttons in den Mails) |
| `MAIL_ALLOWED_DOMAINS` | optional, Standard `mindsquare.de` (kommagetrennt) |

Danach die App im Hub neu starten bzw. „Update anwenden“.

## 5. Inbetriebnahme in mEXP (Admin)

1. **Verwaltung → Mails:** Bei „Einrichtung“ muss jetzt „eingerichtet“ stehen.
2. **„Testmail an mich schicken“** klicken. Die Mail muss im eigenen Postfach ankommen, im Protokoll steht „gesendet“. Bei „Fehler“ zeigt der Tooltip die Meldung von Microsoft: 401/403 bedeutet in der Regel fehlende Zustimmung oder eine zu enge Access Policy.
3. Erst dann **„Mailversand aktiv“** einschalten. Ab diesem Moment gehen Bestätigungen an echte Personen.

## Schutzmechanismen im Code

- Versand ist standardmäßig **aus**. Ohne Einrichtung oder bei ausgeschaltetem Versand wird nichts verschickt, nur protokolliert.
- Nur Empfänger aus `MAIL_ALLOWED_DOMAINS`.
- Jede Person bekommt eine eigene Mail, es gibt keine sichtbaren Mit-Empfänger.
- Ein fehlgeschlagener Versand blockiert nie die Anmeldung oder Anfrage. Er steht nur im Protokoll.
- Für bestehende Anmeldungen werden keine Mails nachträglich verschickt.

## Datenschutz

Die Mails enthalten Vorname, Eventtitel, Termin und Ort. Empfänger sind nur interne Adressen. Das Protokoll (`mail-log`, max. 2000 Einträge) speichert Empfänger, Betreff und Status, aber keinen Mailtext.
