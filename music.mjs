import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';

const exec = promisify(execFile);
// User input is passed as argv, never pasted into the script source.
const run = async (script, ...args) =>
    (await exec('osascript', ['-e', script, ...args], { timeout: 120000 })).stdout.trim();

// Owned: bought, matched or uploaded, or a local file that isn't from a subscription.
export async function ownedSongs() {
    const { stdout } = await exec('osascript', ['-l', 'JavaScript', '-e', `
        const lib = Application('Music').libraryPlaylists[0];
        const t = lib.tracks, f = lib.fileTracks;
        const local = new Map();
        if (f.length) {
            const ids = f.persistentID(), paths = f.location();
            ids.forEach((id, i) => { if (paths[i]) local.set(id, paths[i].toString()); });
        }
        let out = [];
        if (t.length) {
            const ids = t.persistentID(), names = t.name(), artists = t.artist(),
                albums = t.album(), albumArtists = t.albumArtist(), statuses = t.cloudStatus();
            out = ids.map((id, i) => ({ id, name: names[i], artist: artists[i], album: albums[i],
                albumArtist: albumArtists[i] || artists[i], cloudStatus: statuses[i], downloaded: local.has(id), path: local.get(id) }));
        }
        JSON.stringify(out);
    `], { timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(stdout).filter(s => ['purchased', 'matched', 'uploaded'].includes(s.cloudStatus)
        || (s.downloaded && s.cloudStatus !== 'subscription'));
}

export async function download(id) {
    if (!/^[0-9A-F]{16}$/i.test(id ?? '')) throw Object.assign(new Error('Bad id'), { status: 400 });
    await run(`
on run argv
    tell application "Music" to download (first track of library playlist 1 whose persistent ID is (item 1 of argv))
end run`, id);
    return { status: 'download requested' };
}

export async function artwork(id) {
    if (!/^[0-9A-F]{16}$/i.test(id ?? '')) throw Object.assign(new Error('Bad id'), { status: 400 });
    const dir = await mkdtemp(join(tmpdir(), 'art-'));
    try {
        const file = join(dir, 'cover');
        const result = await run(`
on run argv
    tell application "Music"
        set t to first track of library playlist 1 whose persistent ID is (item 1 of argv)
        if (count of artworks of t) is 0 then return "none"
        set coverData to raw data of artwork 1 of t
    end tell
    set f to open for access POSIX file (item 2 of argv) with write permission
    write coverData to f
    close access f
    return "ok"
end run`, id, file);
        return result === 'ok' ? await readFile(file) : null;
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

export async function openStore(url) {
    // app=itunes asks for the Store instead of Apple Music. Safari hands the link to Music.
    const store = new URL(url);
    store.searchParams.set('app', 'itunes');
    await exec('open', ['-a', 'Safari', store.href]);
}

// Music exposes no store buttons to Accessibility, so read the screen and click by position.
const findAndClick = `
ObjC.import('AppKit');
ObjC.import('Vision');
ObjC.import('CoreGraphics');
function run([path, action, name, price]) {
    const req = $.VNRecognizeTextRequest.alloc.init;
    req.usesLanguageCorrection = false;
    $.VNImageRequestHandler.alloc.initWithURLOptions($.NSURL.fileURLWithPath(path), $.NSDictionary.dictionary)
        .performRequestsError($([req]), null);
    const seen = [];
    for (let i = 0; i < req.results.count; i++) {
        const o = req.results.objectAtIndex(i), b = o.boundingBox;
        seen.push({ text: o.topCandidates(1).objectAtIndex(0).string.js,
            x: b.origin.x + b.size.width / 2, y: 1 - b.origin.y - b.size.height / 2, h: b.size.height });
    }
    const squash = s => s.toLowerCase().replace(/\\s/g, '');
    const size = $.NSScreen.screens.objectAtIndex(0).frame.size;
    const click = target => {
        const point = { x: target.x * size.width, y: target.y * size.height };
        for (const type of [$.kCGEventMouseMoved, $.kCGEventLeftMouseDown, $.kCGEventLeftMouseUp]) {
            $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent($(), type, point, $.kCGMouseButtonLeft));
            delay(0.15);
        }
    };
    const exact = label => seen.filter(t => squash(t.text) === squash(label));
        if (action === 'step') {
        // Final confirmation: the text between the question and its Buy button must name the item.
        const ask = seen.find(t => squash(t.text).startsWith('areyousureyouwant'));
        const buy = exact('Buy');
        if (ask) {
            const alnum = s => s.toLowerCase().replace(/[^\\p{L}\\p{N}]/gu, '');
            const asked = seen.filter(t => t.y >= ask.y && buy.length === 1 && t.y < buy[0].y && Math.abs(t.x - ask.x) < 0.15)
                .sort((a, b) => a.y - b.y).map(t => t.text).join('');
            if (buy.length !== 1 || !alnum(asked).includes(alnum(name).slice(0, 15))) return 'mismatch';
            click(buy[0]);
            return 'confirmed';
        }
        // The sign-in heading gets clipped, so look for the link shown at both sign-in steps.
        if (!seen.some(t => squash(t.text).includes('forgotpassword'))) return 'none';
        const events = Application('System Events');
        const field = seen.filter(t => /^[|il]?password$/.test(squash(t.text)));
        if (field.length !== 1) {
            events.keyCode(36); // email step: Return moves on to the password
            return 'email';
        }
        const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
        const password = $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding).js;
        if (!password) return 'rejected';
        click(field[0]);
        events.keystroke(password);
        events.keyCode(36);
        return 'typed';
    }
    if (action === 'library') {
        // The sidebar entry is the leftmost "Albums" on screen.
        const albums = exact('Albums').sort((a, b) => a.x - b.x)[0];
        if (!albums) return 'none';
        click(albums);
        return 'clicked';
    }
    const buttons = exact(price + 'buy');
    if (buttons.length !== 1) return 'retry';
    const button = buttons[0], start = squash(name).slice(0, 15);
    // The large album title must sit above and to the right of the button.
    if (!seen.some(t => squash(t.text).includes(start) && t.h > button.h * 1.3
        && t.x > button.x && t.y < button.y && button.y - t.y < 0.4)) return 'retry';
    click(button);
    return 'clicked';
}`;

// Runs `work` with a fresh screenshot path, then removes the screenshot.
async function withScreen(work) {
    const dir = await mkdtemp(join(tmpdir(), 'buy-'));
    const shot = join(dir, 'screen.png');
    const look = async (action, name = '', price = '', input = '') => {
        await run('tell application "Music" to activate');
        await sleep(1000);
        await exec('screencapture', ['-x', '-m', shot]);
        const child = exec('osascript', ['-l', 'JavaScript', '-e', findAndClick, shot, action, name, price], { timeout: 60000 });
        child.child.stdin.end(input); // the password goes through stdin, never argv
        return (await child).stdout.trim();
    };
    try { return await work(look); } finally { await rm(dir, { recursive: true, force: true }); }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

export const clickBuy = (name, price) => withScreen(async look => {
    for (let attempt = 0; attempt < 3; attempt++) {
        await sleep(3000);
        if (await look('album', name, price) === 'clicked') return true;
    }
    return false;
});

// Answers whichever prompts Apple shows, in any order, until they are gone.
export const finishPurchase = (name, password) => withScreen(async look => {
    let typed = false, confirmed = false, quiet = 0;
    for (let poll = 0; poll < 25; poll++) {
        await sleep(2000);
        const state = await look('step', name, '', typed ? '' : password); // typed once at most
        console.log('purchase step:', state);
        if (state === 'mismatch') return { done: false, status: 'The confirmation names something else. Nothing was confirmed.' };
        if (state === 'typed') typed = true;
        if (state === 'confirmed') confirmed = true;
        quiet = state === 'none' ? quiet + 1 : 0;
        if ((confirmed && quiet >= 2) || (typed && quiet >= 4))
            return { done: true, status: 'Purchase submitted. Check your purchases.' };
        if (state === 'rejected' && poll > 3) return { done: false, status: 'Apple is still asking for the password. Check the Mac.' };
    }
    return { done: false, status: 'Could not finish. Check the Mac and your purchases before retrying.' };
});

// Leaves Music on Albums with its window closed, so the next store link starts clean.
export async function resetMusic() {
    await withScreen(look => look('library'));
    await run(`
tell application "System Events" to tell process "Music"
    repeat with w in (get windows)
        try
            click (first button of w whose subrole is "AXCloseButton")
        end try
    end repeat
end tell`);
    await sleep(1000);
}

export async function closeStoreTabs(url) {
    const album = new URL(url).pathname.split('/').pop(); // the album's numeric id
    await run(`
on run argv
    if application "Safari" is not running then return
    tell application "Safari"
        repeat with w in (get windows)
            try
                repeat with i from (count of tabs of w) to 1 by -1
                    set u to URL of tab i of w
                    if u starts with "https://music.apple.com/" and u contains (item 1 of argv) then close tab i of w
                end repeat
            end try
        end repeat
    end tell
end run`, '/' + album);
}

// Returns { dir, file, name }. The caller removes dir (set only for zips) after sending.
export async function exportFiles(ids, root) {
    const fail = (status, message) => Object.assign(new Error(message), { status });
    const songs = new Map((await ownedSongs()).map(s => [s.id, s]));
    const picked = ids.map(id => songs.get(id));
    if (!picked.length || picked.some(s => !s?.path)) throw fail(404, 'Download these songs to the Mac first');
    const base = await realpath(root) + sep;
    const files = await Promise.all(picked.map(s => realpath(s.path)));
    if (files.some(f => !f.startsWith(base))) throw fail(403, 'A song is outside MEDIA_DIR');
    if (files.length === 1) return { file: files[0], name: basename(files[0]) };
    const dir = await mkdtemp(join(tmpdir(), 'zip-'));
    const file = join(dir, 'album.zip');
    try {
        // -j drops folders, -0 stores (audio is already compressed), -nw takes names literally
        await exec('zip', ['-q', '-j', '-0', '-nw', file, ...files], { timeout: 120000 });
    } catch (e) {
        await rm(dir, { recursive: true, force: true });
        throw e;
    }
    return { dir, file, name: (picked[0].album || 'songs').replace(/[\/:]/g, '_') + '.zip' };
}
