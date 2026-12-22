'use strict';

function idiomaDe(v) {
  return v === 'de' ? 'de' : 'en';
}

function pad(n) { return String(n).padStart(2, '0'); }

/** Log stamp with date. German uses 24-hour clock; English keeps AM/PM. */
function formatLogTime(d, idioma) {
  const dt = d instanceof Date ? d : new Date(d);
  if (idiomaDe(idioma) === 'de') {
    return `${pad(dt.getDate())}.${pad(dt.getMonth() + 1)}.${dt.getFullYear()}, ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
  }
  return dt.toLocaleString('en-US', { year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true });
}

const LOG_DE = [
  [/^Folder "(.+)" linked again to channel "(.+)"\.$/, 'Ordner "$1" wieder mit Kanal "$2" verbunden.'],
  [/^Could not delete the unused channel: (.*)$/, 'Ungenutzter Kanal konnte nicht gelöscht werden: $1'],
  [/^Folder (.+) was deleted before its channel was ready; the channel was removed\.$/, 'Ordner $1 wurde gelöscht, bevor der Kanal fertig war; der Kanal wurde entfernt.'],
  [/^Private channel "(.+)" created for folder (.+)\.$/, 'Privater Kanal "$1" für Ordner $2 angelegt.'],
  [/^Channel renamed to "(.+)"\.$/, 'Kanal umbenannt in "$1".'],
  [/^Could not rename the channel: (.*)$/, 'Kanal konnte nicht umbenannt werden: $1'],
  [/^Folder "(.+)" deleted\. Channel "(.+)" was deleted on Telegram\.$/, 'Ordner "$1" gelöscht. Kanal "$2" wurde auf Telegram gelöscht.'],
  [/^Folder "(.+)" was removed from the drive, but the channel "(.+)" could not be deleted\. The files are still on Telegram\. You can bring the folder back in the Sync tab\.(.*)$/, 'Ordner "$1" wurde vom Laufwerk entfernt, aber der Kanal "$2" konnte nicht gelöscht werden. Die Dateien liegen noch auf Telegram. Du kannst den Ordner im Tab Sync zurückholen.$3'],
  [/^Folders: (.*)$/, 'Ordner: $1'],
  [/^Could not move files into the folder channel: (.*)$/, 'Dateien konnten nicht in den Ordnerkanal verschoben werden: $1'],
  [/^(\d+) file\(s\) stored in the channel of folder (.+)\.$/, '$1 Datei(en) im Kanal von Ordner $2 gespeichert.'],
  [/^Channel renamed on Telegram: folder (.+) is now (.+)\.$/, 'Kanal auf Telegram umbenannt: Ordner $1 heißt jetzt $2.'],
  [/^Private channel "(.+)" found: it became the folder (.+) in the drive\.$/, 'Privater Kanal "$1" gefunden: daraus wurde der Ordner $2 im Laufwerk.'],
  [/^Folder "(.+)" is not in the channel list but the channel still answers; keeping it\.$/, 'Ordner "$1" steht nicht in der Kanalliste, der Kanal antwortet aber noch; er bleibt erhalten.'],
  [/^The channel "(.+)" was deleted on Telegram: removed from the folder list\.$/, 'Kanal "$1" wurde auf Telegram gelöscht: aus der Ordnerliste entfernt.'],
  [/^Channel "(.+)": (\d+) new file\(s\) in folder (.+)\.$/, 'Kanal "$1": $2 neue Datei(en) in Ordner $3.'],
  [/^Channel "(.+)": (\d+) file\(s\) deleted on Telegram left the folder\.$/, 'Kanal "$1": $2 auf Telegram gelöschte Datei(en) sind aus dem Ordner verschwunden.'],
  [/^Folder "(.+)" removed from the folder list by hand\.$/, 'Ordner "$1" von Hand aus der Ordnerliste entfernt.'],
  [/^Saved channel invalid, searching\.\.\. (.*)$/, 'Gespeicherter Kanal ungültig, suche weiter... $1'],
  [/^Stale mount found at (.+) — unmounting first\.$/, 'Alte Einbindung unter $1 gefunden — wird zuerst getrennt.'],
  [/^Mounting with rclone nfsmount at (.+) \(with disk cache\)$/, 'Einbinden mit rclone nfsmount unter $1 (mit Festplatten-Cache)'],
  [/^Mounting with rclone nfsmount at (.+) \(write cache, reads stream from Telegram\)$/, 'Einbinden mit rclone nfsmount unter $1 (Schreibcache, Lesen direkt von Telegram)'],
  [/^rclone exited with code (.+)$/, 'rclone beendet mit Code $1'],
  [/^Encrypted file without the password on this PC: (.+) \(enter the password in Options > Encryption\)$/, 'Verschlüsselte Datei ohne Passwort auf diesem Mac: $1 (Passwort unter Optionen > Verschlüsselung eingeben)'],
  [/^Failed to read (.+) (.*)$/, 'Lesen fehlgeschlagen: $1 $2'],
  [/^Removed missing file from index \(deleted on Telegram\): (.+)$/, 'Fehlende Datei aus dem Index entfernt (auf Telegram gelöscht): $1'],
  [/^Created missing folder for upload: (.+)$/, 'Fehlenden Ordner für den Upload angelegt: $1'],
  [/^Sent to Telegram: (.+) \((.+) MB in (\d+) s, encrypted\)$/, 'An Telegram gesendet: $1 ($2 MB in $3 s, verschlüsselt)'],
  [/^Sent to Telegram: (.+) \((.+) MB in (\d+) s\)$/, 'An Telegram gesendet: $1 ($2 MB in $3 s)'],
  [/^Could not delete old messages (.*)$/, 'Alte Nachrichten konnten nicht gelöscht werden: $1'],
  [/^The drive was unmounted unexpectedly\.$/, 'Das Laufwerk wurde unerwartet getrennt.'],
  [/^Encryption key created\. Keep the password: without it nobody can open the encrypted files\.$/, 'Verschlüsselungsschlüssel angelegt. Passwort aufbewahren: ohne es kann niemand die verschlüsselten Dateien öffnen.'],
  [/^Encryption on: the next uploaded files are encrypted\.$/, 'Verschlüsselung an: die nächsten Uploads werden verschlüsselt.'],
  [/^Encryption off for the next uploads \(files already encrypted still open\)\.$/, 'Verschlüsselung für die nächsten Uploads aus (bereits verschlüsselte Dateien lassen sich weiter öffnen).'],
  [/^Encryption password accepted: the encrypted files open on this computer now\.$/, 'Verschlüsselungspasswort angenommen: die verschlüsselten Dateien lassen sich auf diesem Mac öffnen.'],
  [/^Encryption password changed\.$/, 'Verschlüsselungspasswort geändert.'],
  [/^No saved login \(key: (.+), session: (.+)\)\. Showing login\.$/, 'Kein gespeicherter Login (Schlüssel: $1, Sitzung: $2). Login wird angezeigt.'],
  [/^Signing in with the saved login\.\.\.$/, 'Anmeldung mit dem gespeicherten Login...'],
  [/^Telegram ended this session \(removed under Devices\?\)\. Sign in again\.$/, 'Telegram hat diese Sitzung beendet (unter Geräte entfernt?). Bitte erneut anmelden.'],
  [/^No connection to Telegram \((.+)\)\. Retrying in (\d+)s\.\.\.$/, 'Keine Verbindung zu Telegram ($1). Neuer Versuch in $2 s...'],
  [/^Code sent to (.+) \(in the Telegram app\)$/, 'Code gesendet an $1 (in der Telegram-App)'],
  [/^Code sent to (.+) \(by SMS\)$/, 'Code gesendet an $1 (per SMS)'],
  [/^Signed in as (.+)$/, 'Angemeldet als $1'],
  [/^Private channel created: (.+)$/, 'Privater Kanal angelegt: $1'],
  [/^Using channel: (.+)$/, 'Verwende Kanal: $1'],
  [/^This account has encrypted files: enter the password in Options > Encryption to open them on this computer\.$/, 'Dieses Konto hat verschlüsselte Dateien: Passwort unter Optionen > Verschlüsselung eingeben, damit sie sich auf diesem Mac öffnen lassen.'],
  [/^Index restored from Telegram \((\d+) files\)\.$/, 'Index von Telegram wiederhergestellt ($1 Dateien).'],
  [/^Could not read the index from the channel: (.*)$/, 'Index konnte nicht aus dem Kanal gelesen werden: $1'],
  [/^Index: (\d+) files, (\d+) folders\.$/, 'Index: $1 Dateien, $2 Ordner.'],
  [/^Changes from another computer applied \(([+-]?\d+) files\)\.$/, 'Änderungen vom anderen Computer übernommen ($1 Dateien).'],
  [/^Could not check for changes: (.*)$/, 'Änderungen konnten nicht geprüft werden: $1'],
  [/^Sincronizando (\d+) conversa\(s\)\.\.\.$/, 'Synchronisiere $1 Chat(s)...'],
  [/^Sync: (.+) -> (\d+) new file\(s\)\.$/, 'Sync: $1 -> $2 neue Datei(en).'],
  [/^Sync finished: (\d+) new file\(s\) in the drive \(Telegram folder\)\.$/, 'Sync fertig: $1 neue Datei(en) im Laufwerk (Ordner Telegram).'],
  [/^Sync failed: (.*)$/, 'Sync fehlgeschlagen: $1'],
  [/^Change check failed: (.*)$/, 'Prüfung auf Änderungen fehlgeschlagen: $1'],
  [/^Folder (.+) back in the drive \(channel "(.+)"\)\.$/, 'Ordner $1 wieder im Laufwerk (Kanal "$2").'],
  [/^Local server ready on port (.+)$/, 'Lokaler Server bereit auf Port $1'],
  [/^Volume mounted at (.+) \((.+)\)\.$/, 'Volume eingebunden unter $1 ($2).'],
  [/^Disk space freed: (.+) GB of old cache deleted\.$/, 'Speicherplatz frei: $1 GB alter Cache gelöscht.'],
  [/^(\d+) old cache folder\(s\) have unfinished uploads; kept on disk\.$/, '$1 alter Cache-Ordner hat unfertige Uploads; bleibt auf der Festplatte.'],
  [/^Could not clean the old cache: (.*)$/, 'Alter Cache konnte nicht aufgeräumt werden: $1'],
  [/^Drive unmounted\.$/, 'Laufwerk getrennt.'],
  [/^Upload cache is on an encrypted disk image\.$/, 'Der Upload-Cache liegt auf einem verschlüsselten Image.'],
  [/^Could not close the encrypted cache: (.*)$/, 'Der verschlüsselte Cache konnte nicht geschlossen werden: $1'],
  [/^Read cache cleared\.$/, 'Lese-Cache geleert.'],
  [/^Index backup failed: (.*)$/, 'Index-Sicherung fehlgeschlagen: $1'],
  [/^Could not check the channel index: (.*)$/, 'Kanal-Index konnte nicht geprüft werden: $1'],
  [/^Index saved to Telegram \(rev (.+)\)\.$/, 'Index auf Telegram gespeichert (Rev. $1).'],
  [/^Thumbnails: could not prepare: (.*)$/, 'Miniaturen: Vorbereitung fehlgeschlagen: $1'],
  [/^Thumbnails: file took too long, skipping: (.+)$/, 'Miniaturen: Datei hat zu lange gedauert, übersprungen: $1'],
  [/^Category migration: kept (.+) \((.+) already exists\)\.$/, 'Kategorie-Umstellung: $1 behalten ($2 existiert schon).'],
  [/^Category migration failed for (.+): (.*)$/, 'Kategorie-Umstellung fehlgeschlagen für $1: $2'],
  [/^Category migration: (\d+) folder\(s\) renamed to English\.$/, 'Kategorie-Umstellung: $1 Ordner auf Englisch umbenannt.'],
  [/^Main channel: (\d+) file\(s\) deleted on Telegram removed from the drive\.$/, 'Hauptkanal: $1 auf Telegram gelöschte Datei(en) aus dem Laufwerk entfernt.'],
  [/^Error mounting: (.*)$/, 'Fehler beim Einbinden: $1'],
  [/^Did not reconnect: (.*)$/, 'Wiederverbindung fehlgeschlagen: $1'],
  [/^Error: (.*)$/, 'Fehler: $1'],
  [/^Could not delete the channel: (.*)$/, 'Kanal konnte nicht gelöscht werden: $1'],
  [/^Sharing file (.+)\.\.\.$/, 'Datei $1 wird geteilt...'],
  [/^Shared file (.+) with (.+)\.$/, 'Datei $1 mit $2 geteilt.'],
];

const ERROS_DE = {
  'Invalid phone number. Include the country code, e.g. +1 555 000 0000': 'Ungültige Telefonnummer. Ländervorwahl angeben, z. B. +49 151 0000000.',
  'Wrong code.': 'Falscher Code.',
  'The code expired. Request another one.': 'Der Code ist abgelaufen. Bitte einen neuen anfordern.',
  'Wrong two-step verification password.': 'Falsches Passwort für die zweistufige Bestätigung.',
  'This Telegram app key is not valid. Check the api_id and api_hash in Options.': 'Dieser Telegram-App-Schlüssel ist ungültig. api_id und api_hash unter Optionen prüfen.',
  'Too many attempts. Wait a few minutes.': 'Zu viele Versuche. Bitte ein paar Minuten warten.',
  'This number is banned by Telegram.': 'Diese Nummer ist bei Telegram gesperrt.',
  'Incomplete number. Include the country code, e.g. +1 555 000 0000': 'Unvollständige Nummer. Ländervorwahl angeben, z. B. +49 151 0000000.',
  'App key not configured.': 'App-Schlüssel ist nicht eingerichtet.',
  'Sign in to Telegram first.': 'Bitte zuerst bei Telegram anmelden.',
  'No encrypted files in this account.': 'In diesem Konto gibt es keine verschlüsselten Dateien.',
  'Encryption is not turned on yet.': 'Die Verschlüsselung ist noch nicht eingeschaltet.',
  'api_id must be 5 to 12 digits.': 'api_id muss 5 bis 12 Ziffern haben.',
  'api_id must be a number.': 'api_id muss eine Zahl sein.',
  'api_hash must be 32 hexadecimal characters (0-9, a-f).': 'api_hash muss 32 Hex-Zeichen haben (0-9, a-f).',
  'The password must be at least 6 characters.': 'Das Passwort muss mindestens 6 Zeichen haben.',
  'Folder not found.': 'Ordner nicht gefunden.',
  'That channel was deleted on Telegram.': 'Dieser Kanal wurde auf Telegram gelöscht.',
  'Request the code first': 'Bitte zuerst den Code anfordern.',
  'This number has no Telegram account. Create the account in the Telegram app first.': 'Zu dieser Nummer gibt es kein Telegram-Konto. Bitte das Konto zuerst in der Telegram-App anlegen.',
  'Upload cancelled': 'Upload abgebrochen.',
  'Empty files are not sent to Telegram': 'Leere Dateien werden nicht an Telegram gesendet.',
  'Unknown chat': 'Unbekannter Chat.',
  'Failed to download chunk': 'Datenblock konnte nicht geladen werden.',
  'Telegram refused this app key (API_ID_INVALID). Check api_id and api_hash at my.telegram.org.': 'Telegram hat diesen App-Schlüssel abgelehnt (API_ID_INVALID). api_id und api_hash auf my.telegram.org prüfen.',
  'Telegram asked to wait a bit. Try again in a few minutes.': 'Telegram bittet um eine kurze Wartezeit. Bitte in ein paar Minuten erneut versuchen.',
  'rclone is missing. Put the macOS binary at vendor/rclone.': 'rclone fehlt. Die macOS-Datei muss unter vendor/rclone liegen.',
  'The cache cannot live inside the Tele2Drive volume itself.': 'Der Cache darf nicht im Tele2Drive-Volume selbst liegen.',
  'The encrypted cache needs the encryption key.': 'Der verschlüsselte Cache braucht den Verschlüsselungsschlüssel.',
  'The encrypted cache could not be opened.': 'Der verschlüsselte Cache konnte nicht geöffnet werden.',
  'The encrypted cache could not be closed.': 'Der verschlüsselte Cache konnte nicht geschlossen werden.',
  'Another account already uses this folder.': 'Ein anderes Konto verwendet diesen Ordner schon.',
  'That path is not a folder.': 'Dieser Pfad ist kein Ordner.',
  'That folder already exists and is not empty.': 'Dieser Ordner existiert schon und ist nicht leer.',
  'Account not found.': 'Konto nicht gefunden.',
  'Authentication is not available on this Mac.': 'Die Bestätigung ist auf diesem Mac nicht verfügbar.',
  'Authentication was cancelled or failed.': 'Die Bestätigung wurde abgebrochen oder ist fehlgeschlagen.',
  'The last account stays.': 'Das letzte Konto bleibt erhalten.',
  'The first account stays.': 'Das erste Konto bleibt erhalten.',
  'Account name is empty.': 'Der Kontoname ist leer.',
  'Unknown version.': 'Unbekannte Version.',
  'No release page to open yet.': 'Noch keine Release-Seite zum Öffnen.',
  'Mount the drive first.': 'Bitte zuerst das Laufwerk einbinden.',
  'Choose a file from the Tele2Drive volume.': 'Bitte eine Datei vom Tele2Drive-Volume wählen.',
  'Choose a file, not a folder.': 'Bitte eine Datei wählen, keinen Ordner.',
  'File not found in the drive.': 'Datei im Laufwerk nicht gefunden.',
  'This file is larger than 2 GB. Telegram cannot receive it as one message.': 'Diese Datei ist größer als 2 GB. Telegram kann sie nicht als eine Nachricht empfangen.',
  'This file is encrypted. Enter the encryption password in Options to open it.': 'Diese Datei ist verschlüsselt. Passwort unter Optionen eingeben, damit sie sich öffnen lässt.',
  'The file could not be read completely.': 'Die Datei konnte nicht vollständig gelesen werden.',
  'Enter a Telegram username or phone number.': 'Telegram-Benutzername oder Telefonnummer eingeben.',
  'Telegram user not found. Use @username, or a phone number that is in your contacts.': 'Telegram-Nutzer nicht gefunden. @Benutzername verwenden oder eine Nummer aus deinen Kontakten.',
  'Share only with a Telegram user.': 'Nur mit einem Telegram-Nutzer teilen.',
  'Bots cannot receive a shared drive file this way.': 'Bots können so keine geteilte Laufwerksdatei empfangen.',
  'That Telegram account is deleted.': 'Dieses Telegram-Konto ist gelöscht.',
  'Enter the proxy host.': 'Bitte den Proxy-Host eingeben.',
  'Proxy port must be between 1 and 65535.': 'Der Proxy-Port muss zwischen 1 und 65535 liegen.',
  'Enter the MTProxy secret.': 'Bitte das MTProxy-Secret eingeben.',
};

function traduzLog(texto, idioma) {
  if (idiomaDe(idioma) !== 'de') return String(texto);
  let s = String(texto);
  s = s.replace(/\(with disk cache\)/g, '(mit Festplatten-Cache)');
  s = s.replace(/\(write cache, reads stream from Telegram\)/g, '(Schreibcache, Lesen direkt von Telegram)');
  for (const [re, dest] of LOG_DE) {
    if (re.test(s)) return s.replace(re, dest);
  }
  if (ERROS_DE[s]) return ERROS_DE[s];
  const m = /^Could not reach Telegram to check the key: (.*)$/.exec(s);
  if (m) return 'Telegram war zur Prüfung des Schlüssels nicht erreichbar: ' + m[1];
  const m2 = /^Incomplete upload \((\d+) of (\d+) bytes\)$/.exec(s);
  if (m2) return `Unvollständiger Upload (${m2[1]} von ${m2[2]} Bytes)`;
  const m3 = /^The folder (.+) is not empty\. Move those files away or pick another mount folder\.$/.exec(s);
  if (m3) return `Der Ordner ${m3[1]} ist nicht leer. Dateien wegräumen oder einen anderen Ordner wählen.`;
  const m4 = /^rclone could not mount: (.*)$/.exec(s);
  if (m4) return 'rclone konnte nicht einbinden: ' + m4[1];
  const m5 = /^Timed out waiting for the volume to appear in Finder\. (.*)$/.exec(s);
  if (m5) return 'Zeitüberschreitung: das Volume ist in Finder nicht erschienen. ' + m5[1];
  const m6 = /^Another folder (.+) already exists\. Rename it first\.$/.exec(s);
  if (m6) return `Ein anderer Ordner ${m6[1]} existiert schon. Bitte zuerst umbenennen.`;
  return s;
}

function traduzErro(texto, idioma) {
  return traduzLog(texto, idioma);
}

const UI_MAIN = {
  en: {
    trayOpen: 'Open Tele2Drive',
    trayFinder: 'Open in Finder',
    trayMount: 'Mount volume',
    trayUnmount: 'Unmount',
    trayQuit: 'Quit',
    trayMounted: (p) => `Tele2Drive — mounted at ${p}`,
    trayHint: 'Still running in the menu bar. The volume stays mounted.',
    uploadTitle: 'Upload in progress',
    uploadMsg: 'Files are being sent to Telegram right now. If you quit, those copies are interrupted: just copy them again later.',
    wait: 'Wait',
    quitAnyway: 'Quit anyway',
    cacheDialog: 'Tele2Drive cache folder',
    sharePickTitle: 'Choose a file from the Tele2Drive volume',
    authRevealHash: 'Show the Telegram api_hash',
  },
  de: {
    trayOpen: 'Tele2Drive öffnen',
    trayFinder: 'In Finder öffnen',
    trayMount: 'Volume einbinden',
    trayUnmount: 'Trennen',
    trayQuit: 'Beenden',
    trayMounted: (p) => `Tele2Drive — eingebunden unter ${p}`,
    trayHint: 'Läuft weiter in der Menüleiste. Das Volume bleibt eingebunden.',
    uploadTitle: 'Upload läuft',
    uploadMsg: 'Gerade werden Dateien an Telegram gesendet. Beim Beenden werden diese Kopien unterbrochen: einfach später erneut kopieren.',
    wait: 'Warten',
    quitAnyway: 'Trotzdem beenden',
    cacheDialog: 'Tele2Drive-Cache-Ordner',
    sharePickTitle: 'Datei vom Tele2Drive-Volume wählen',
    authRevealHash: 'Telegram-api_hash anzeigen',
  },
};

function tMain(idioma, key, ...args) {
  const pack = UI_MAIN[idiomaDe(idioma)] || UI_MAIN.en;
  const v = pack[key] ?? UI_MAIN.en[key] ?? key;
  return typeof v === 'function' ? v(...args) : v;
}

module.exports = { idiomaDe, formatLogTime, traduzLog, traduzErro, tMain };
