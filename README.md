# Tele2Drive für macOS

Inoffizieller Mac-Port von [Tele2Drive](https://github.com/dimzfrantic/Tele2Drive) (englischer Fork von Xerife TeleDisco). Nur zum persönlichen Ausprobieren.

Telegram wird als Ordner in Finder eingehängt, standardmäßig `~/Tele2Drive`. Die Dateien liegen weiter in einem privaten Kanal deines eigenen Telegram-Kontos.

> Beta. Nur mit Dateien testen, von denen du eine Kopie hast.

## Start

Voraussetzungen: macOS, Node.js 20+, ein Telegram-Konto und eine eigene App-Key von [my.telegram.org](https://my.telegram.org) (*API development tools*).

```bash
cd tele2drive-mac
npm install
npm start
```

Fertiges Paket (Apple Silicon, unsigniert):

```bash
npm run dist
open dist/Tele2Drive-Mac-0.11.1-arm64.dmg
```

Die App ist unsigniert, wie die Windows-Dateien vom Original. Beim ersten Öffnen blockiert macOS sie. Dann in den Systemeinstellungen unter Datenschutz & Sicherheit auf „Dennoch öffnen“ gehen.

Beim ersten Start `api_id` und `api_hash` eintragen, dann per QR-Code oder Telefonnummer anmelden. Danach erscheint der Ordner in Finder.

rclone für Apple Silicon gehört nach `vendor/rclone` und ist nicht im Repository. Die macOS-ARM64-Datei von [rclone](https://rclone.org/downloads/) dorthin legen und ausführbar machen. macFUSE ist nicht nötig: der Mount läuft über `rclone nfsmount` und den NFS-Client von macOS.

## Was anders ist als unter Windows

- Kein Laufwerksbuchstabe, sondern ein Ordner (änderbar vor dem Mount).
- Kein WinFsp. Schreiben braucht unter macOS einen kleinen rclone-Schreibcache. Ist die Laufwerksverschlüsselung entsperrt, liegt dieser Cache auf einem verschlüsselten Image und wird beim Trennen wieder geschlossen.
- Sitzung und App-Key liegen in der Keychain über Electrons `safeStorage`.
- Updates der Windows-Releases werden nicht angeboten.

## Lizenz und Credits

Original: **Xerife TeleDisco** © 2026 **Xerife Tech**.  
Englischer Fork: **Tele2Drive** von **dimzfrantic**.  
Dieser Ordner ist ein persönlicher Mac-Port und gibt sich nicht als das Original aus.

rclone (MIT), GramJS (MIT), Electron (MIT). Siehe `LICENSE` und `LICENCA.txt`.
