# Update-Server einrichten – Schritt für Schritt

Die App **Zuglord Historie** soll sich neue Monatsdaten selbst ziehen.
Dafür braucht sie eine feste Adresse im Internet, unter der die
Update-Dateien liegen. Das geht kostenlos mit **GitHub Pages** – kein
eigener Server, keine Kosten, kein Programmieren für dich.

Alles ist schon vorbereitet: Du musst nur ein Konto anlegen, eine
ZIP-Datei hochladen und eine Einstellung anklicken. Danach gibst du
Keks die Adresse, und Keks baut die finale App damit.

**Zeitaufwand: ca. 10 Minuten.**

---

## Schritt 1: GitHub-Konto kostenlos erstellen

1. Im Browser **https://github.com** öffnen.
2. Oben rechts auf **„Sign up“** klicken (heißt: registrieren).
3. Eine **E-Mail-Adresse** eintragen, die du benutzt.
4. Ein **Passwort selbst wählen** und einen **Benutzernamen** aussuchen.
   Der Benutzername wird Teil deiner Adresse, z. B. `zuglord-don`.
   Merke ihn dir oder schreibe ihn auf.
5. Den Anweisungen auf dem Bildschirm folgen. GitHub schickt dir eine
   E-Mail mit einem Code – den Code auf der Seite eintragen.
6. Fertig, du bist eingeloggt.

> ⚠️ **Wichtig:** E-Mail und Passwort gehören nur dir.
> **Nichts davon an Keks senden** – Keks braucht nur die fertige
> Adresse aus Schritt 5, sonst nichts.

## Schritt 2: Repository „zuglord-historie“ anlegen

Ein „Repository“ ist einfach ein Ordner im Internet, in dem die
Update-Dateien liegen.

1. Auf GitHub oben rechts auf das **+** klicken, dann
   **„New repository“**.
2. Bei **„Repository name“** eintragen: `zuglord-historie`
3. **„Public“** auswählen (öffentlich – muss so sein, sonst kann die
   App die Dateien nicht laden; es stehen keine persönlichen Daten
   darin, nur Fahrplandaten).
4. **Keine** Häkchen bei „Add a README file“ usw. setzen – der Ordner
   soll leer bleiben, die Dateien kommen aus der ZIP.
5. Auf den grünen Knopf **„Create repository“** klicken.

## Schritt 3: ZIP herunterladen und entpacken

1. Die Datei **`zuglord-historie-server.zip`** herunterladen (bekommst
   du von Keks im Chat).
2. Die ZIP auf dem Computer **entpacken** (Rechtsklick →
   „Alle extrahieren“ / „Hier entpacken“).
3. Im entpackten Ordner liegen unter anderem:
   `index.html`, `index.json`, der Ordner `packages` mit den
   Monatsdaten, der Ordner `tools` und der Ordner `.github`.

   > Der Ordner `.github` ist wichtig (er sorgt für die monatlichen
   > automatischen Updates). Falls du ihn nicht siehst: Im Explorer
   > unter „Ansicht“ die Option „Ausgeblendete Elemente“ einschalten.

## Schritt 4: Dateien per Web-Oberfläche hochladen (Drag & Drop)

1. Dein neues Repository auf GitHub öffnen:
   `https://github.com/DEIN-BENUTZERNAME/zuglord-historie`
2. Auf **„uploading an existing file“** klicken (steht auf der Seite
   des leeren Repositorys) – oder oben **„Add file“ → „Upload files“**.
3. **Alle Dateien und Ordner** aus dem entpackten ZIP-Ordner mit der
   Maus in das große Feld auf der GitHub-Seite ziehen (Drag & Drop).
   Auch die Ordner `packages`, `tools` und `.github` komplett
   mitziehen.
4. Warten, bis alle Dateien hochgeladen sind (ca. 40 MB, kann je nach
   Leitung ein paar Minuten dauern).
5. Unten auf den grünen Knopf **„Commit changes“** klicken.
   („Commit“ heißt einfach: speichern.)

## Schritt 5: GitHub Pages aktivieren und Adresse kopieren

1. Im Repository oben auf **„Settings“** klicken (Zahnrad).
2. Links im Menü auf **„Pages“** klicken.
3. Bei **„Branch“** den Eintrag **`main`** auswählen und auf
   **„Save“** klicken.
4. Kurz warten (1–2 Minuten) und die Seite neu laden. Oben steht dann:
   „Your site is live at …“ mit deiner Adresse, zum Beispiel:

   ```
   https://zuglord-don.github.io/zuglord-historie/
   ```

5. **Diese Adresse kopieren und an Keks geben** – mehr braucht Keks
   nicht. Kein Passwort, keine E-Mail.

## Schritt 6: Keks baut die finale App

Keks trägt deine Adresse fest in die App ein und baut die finale APK.
Danach:

- Die App prüft bei jedem Start automatisch, ob ein neuer Monat da
  ist, und lädt ihn herunter (Prüfsumme wird kontrolliert).
- Einmal im Monat erzeugt GitHub automatisch das neue Monatspaket aus
  den öffentlichen Fahrplandaten und stellt es bereit – du musst
  nichts mehr tun.
- Daten, die älter als ein Jahr sind, löscht die App selbst.
- **Die Server-URL in der App nicht ändern – sonst sind keine
  Updates möglich.**

---

## Wenn etwas klemmt

- **„Your site is live“ erscheint nicht:** 2–3 Minuten warten, Seite
  neu laden. Prüfen, ob bei Settings → Pages wirklich Branch `main`
  ausgewählt und gespeichert ist.
- **Hochladen bricht ab:** Die Dateien in zwei Portionen hochladen
  (erst `packages`, dann den Rest) – „Add file“ → „Upload files“
  geht jederzeit wieder.
- **Ordner `.github` fehlt nach dem Upload:** Im Repository muss es
  den Ordner `.github/workflows` mit der Datei `update.yml` geben,
  sonst laufen die monatlichen Updates nicht. Notfalls den Ordner
  einzeln noch einmal hochladen.
- **Adresse vergessen:** Sie steht immer unter Settings → Pages und
  lautet `https://DEIN-BENUTZERNAME.github.io/zuglord-historie/`.

## Alternative (nur der Vollständigkeit halber)

Statt GitHub Pages ginge auch ein kostenloser **Hugging-Face-Space**
(statische Dateien). GitHub Pages ist für diesen Zweck einfacher,
weil dort auch die monatliche Automatik (GitHub Actions) kostenlos
mitläuft. Empfehlung: GitHub, wie oben beschrieben.

## Was in der ZIP steckt

- `index.json` – Liste der verfügbaren Monate mit Größe und
  SHA-256-Prüfsumme (die App prüft damit jeden Download).
- `packages/month-YYYY-MM.db.gz` – die Monatspakete
  (Dezember 2025 bis November 2026, je ca. 3,2–3,7 MB).
- `index.html` – einfache Startseite.
- `.github/workflows/update.yml` – monatliche Automatik: neue
  Monatsdaten von Hugging Face holen, Paket erzeugen, `index.json`
  aktualisieren.
- `tools/` – die Programme dafür (Indexer, Paket-Export, Index).

Datenquelle: piebro/deutsche-bahn-data (Hugging Face, CC BY 4.0,
DB-Daten). Keine offiziellen DB-Angaben.
