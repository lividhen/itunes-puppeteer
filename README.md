# Music puppeteer (macOS, Node 18+)
A VERY vibe coded puppeteer for itunes to purchase and download music from your web browser. Android and Linux dont have clients that can do that but I *only* use Android and Linux.
Purchasing individual songs does not currently work.
It is very, VERY slow.  

## Mac setup
- In Music, sign in and turn on the iTunes Store (Settings > General). Turn on Sync Library if available.
- In System Settings > Privacy & Security, allow Terminal under Accessibility and under Screen & System Audio Recording, then reopen Terminal. Allow Automation when asked.

## Generate certificates (once)
Run these in the `itunes-server` folder:

    openssl req -x509 -newkey rsa:2048 -nodes -days 365 -keyout key.pem -out cert.pem -subj "/CN=192.168.1.12" -addext "subjectAltName=IP:192.168.1.12"
    chmod 600 key.pem

Keep `key.pem` private. The certificate lasts one year. If the Mac's address changes, run the command again with the new address.

## Launch
Create a token in each new Terminal window (or `export` a saved one):

    export TOKEN=$(openssl rand -hex 24); echo $TOKEN

Then start the server:

    CERT=cert.pem KEY=key.pem HOST=192.168.1.XX PORT=1236 ALLOW_PURCHASE=1 node server.mjs

Open https://192.168.1.XX:1236, accept the self-signed certificate warning and paste the token.

`ALLOW_PURCHASE=1` lets the server complete real purchases. Without it, Buy only opens the store page.
Keep the Mac awake and unlocked. Song purchases need you to click the song's price on the Mac.
Use a network you trust and do not forward the port on your router.

## Settings
| Variable | Default | Meaning |
|---|---|---|
| `HOST`, `PORT` | `127.0.0.1`, `1234` | Where the server listens |
| `COUNTRY` | `us` | Store country |
| `MAX_PRICE` | `2` | Highest song price |
| `MAX_ALBUM_PRICE` | `15` | Highest album price |
| `MEDIA_DIR` | `~/Music/Music/Media.localized/Music` | Folder that songs may be saved from |

## API
Send `Authorization: Bearer <TOKEN>`.

- `GET /search?q=`, `GET /albums?q=` search the store
- `GET /library` lists songs you own
- `GET /art?id=` returns cover art
- `GET /file?ids=<id,id>` sends a song, or a zip of several
- `POST /download {"id":"<library id>"}` downloads to the Mac
- `POST /buy {"trackId":123,"expectedPrice":1.29,"password":"..."}` (use `albumId` for albums)

