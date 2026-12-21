import http from 'node:http';
import https from 'node:https';
import { createReadStream, readFileSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { timingSafeEqual } from 'node:crypto';
import * as music from './music.mjs';

const { TOKEN = '', HOST = '127.0.0.1', PORT = '1234', COUNTRY = 'us',
    ALLOW_PURCHASE = '0', MAX_PRICE = '2', MAX_ALBUM_PRICE = '15', CERT, KEY,
    MEDIA_DIR = `${homedir()}/Music/Music/Media.localized/Music` } = process.env;
if (TOKEN.length < 16) throw new Error('Set TOKEN to at least 16 characters');

const page = readFileSync(new URL('./index.html', import.meta.url));
const fail = (status, message) => Object.assign(new Error(message), { status });
const authed = req => {
    const a = Buffer.from(req.headers.authorization ?? '');
    const b = Buffer.from(`Bearer ${TOKEN}`);
    return a.length === b.length && timingSafeEqual(a, b);
};

async function apple(path, params) {
    const res = await fetch(`https://itunes.apple.com/${path}?${new URLSearchParams(params)}`);
    if (!res.ok) throw fail(502, `Apple returned ${res.status}`);
    return (await res.json()).results.map(r => ({
        trackId: r.trackId, name: r.trackName, artist: r.artistName, album: r.collectionName,
        price: r.trackPrice, currency: r.currency, url: r.trackViewUrl, art: r.artworkUrl100
    }));
}

async function body(req) {
    let data = '';
    for await (const chunk of req) {
        data += chunk;
        if (data.length > 4096) throw fail(413, 'Body too large');
    }
    try { return JSON.parse(data) ?? {}; } catch { throw fail(400, 'Invalid JSON'); }
}

async function albums(term) {
    const params = new URLSearchParams({ term, country: COUNTRY, entity: 'album', limit: 20 });
    const res = await fetch(`https://itunes.apple.com/search?${params}`);
    if (!res.ok) throw fail(502, `Apple returned ${res.status}`);
    return (await res.json()).results.map(r => ({
        albumId: r.collectionId, album: r.collectionName, artist: r.artistName,
        tracks: r.trackCount, price: r.collectionPrice, currency: r.currency, url: r.collectionViewUrl, art: r.artworkUrl100
    }));
}

const key = (...parts) => parts.map(p => String(p ?? '').trim().toLowerCase()).join('|');

// An album counts as owned only when you have at least as many songs as it lists.
async function markOwned(items) {
    const songs = await music.ownedSongs();
    const names = new Set(songs.map(s => key(s.artist, s.name)));
    const albumSongs = new Map();
    for (const s of songs) {
        const k = key(s.albumArtist, s.album);
        albumSongs.set(k, (albumSongs.get(k) ?? new Set()).add(key(s.name)));
    }
    return items.map(i => ({ ...i, owned: i.albumId
        ? (albumSongs.get(key(i.artist, i.album))?.size ?? 0) >= i.tracks
        : names.has(key(i.artist, i.name)) }));
}

let buying = false;
// Tidying up must never turn a finished purchase into an error.
const tidy = step => step().catch(e => console.error('cleanup:', e.message));
async function buy({ trackId, albumId, expectedPrice, password }) {
    if (ALLOW_PURCHASE === '1' && (typeof password !== 'string' || !password)) throw fail(400, 'Password required');
    const isAlbum = albumId !== undefined;
    const id = isAlbum ? albumId : trackId;
    if (!Number.isInteger(id)) throw fail(400, 'trackId or albumId must be a number');
    const res = await fetch(`https://itunes.apple.com/lookup?${new URLSearchParams({ id, country: COUNTRY })}`);
    if (!res.ok) throw fail(502, `Apple returned ${res.status}`);
    const [r] = (await res.json()).results;
    if (!r || r.wrapperType !== (isAlbum ? 'collection' : 'track')) throw fail(404, 'Item not found');
    const item = isAlbum
        ? { name: r.collectionName, price: r.collectionPrice, url: r.collectionViewUrl }
        : { name: r.trackName, price: r.trackPrice, url: r.trackViewUrl };
    const [checked] = await markOwned([isAlbum
        ? { albumId: id, album: item.name, artist: r.artistName, tracks: r.trackCount }
        : { name: item.name, artist: r.artistName }]);
    if (checked.owned) throw fail(409, 'You already own this');
    if (!(item.price > 0)) throw fail(409, 'Not for sale');
    if (item.price !== expectedPrice) throw fail(409, `Price is ${item.price}, not ${expectedPrice}`);
    if (item.price > Number(isAlbum ? MAX_ALBUM_PRICE : MAX_PRICE)) throw fail(403, 'Above the price limit');
    if (buying) throw fail(429, 'A purchase is already in progress');
    buying = true;
    try {
        if (ALLOW_PURCHASE === '1') await tidy(music.showLibraryAlbums); // leave any old Store page first
        await music.openStore(item.url);
        if (ALLOW_PURCHASE !== '1') return { status: 'opened', item };
        const label = new Intl.NumberFormat('en-US', { style: 'currency', currency: r.currency }).format(item.price);
        try {
            if (isAlbum) await music.clickBuy(item.name, label);
        } catch (e) {
            console.error(e.message); // the Buy button can still be clicked on the Mac
        }
        const result = await music.finishPurchase(item.name, password);
        if (result.done) {
            await tidy(() => music.closeStoreTabs(item.url));
            await tidy(music.showLibraryAlbums);
        }
        return { ...result, item };
    } finally {
        buying = false;
    }
}

async function sendFile(res, ids) {
    const { dir, file, name } = await music.exportFiles(ids, MEDIA_DIR);
    try {
        res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': (await stat(file)).size,
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`
        });
        await pipeline(createReadStream(file), res);
    } finally {
        if (dir) await rm(dir, { recursive: true, force: true });
    }
}

const tls = CERT && KEY ? { cert: readFileSync(CERT), key: readFileSync(KEY) } : null;
const handle = async (req, res) => {
    const send = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
    };
    try {
        if (req.method === 'GET' && req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(page);
        }
        if (!authed(req)) return send(401, { error: 'Unauthorized' });
        const url = new URL(req.url, 'http://localhost');
        const q = url.searchParams.get('q');
        const route = `${req.method} ${url.pathname}`;
        if (route === 'GET /search' && q)
            return send(200, await markOwned(await apple('search', { term: q, country: COUNTRY, entity: 'song', limit: 20 })));
        if (route === 'GET /albums' && q) return send(200, await markOwned(await albums(q)));
        if (route === 'GET /library')
            return send(200, (await music.ownedSongs()).map(({ path, ...song }) => song));
        if (route === 'GET /file') return await sendFile(res, (url.searchParams.get('ids') ?? '').split(','));
        if (route === 'GET /art') {
            const image = await music.artwork(url.searchParams.get('id'));
            if (!image) return send(404, { error: 'No artwork' });
            res.writeHead(200, { 'Content-Type': image[0] === 0x89 ? 'image/png' : 'image/jpeg' });
            return res.end(image);
        }
        if (route === 'POST /download') return send(200, await music.download((await body(req)).id));
        if (route === 'POST /buy') {
            const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
            if (!req.socket.encrypted && !local) throw fail(403, 'Use HTTPS to send your password (see README)');
            return send(200, await buy(await body(req)));
        }
        send(404, { error: 'Unknown route or missing q' });
    } catch (e) {
        if (res.headersSent) return res.destroy();
        send(e.status ?? 500, { error: e.message });
    }
};
(tls ? https.createServer(tls, handle) : http.createServer(handle))
    .listen(Number(PORT), HOST, () => console.log(`Listening on ${tls ? 'https' : 'http'}://${HOST}:${PORT}`));
