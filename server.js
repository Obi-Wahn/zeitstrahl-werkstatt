#!/usr/bin/env node
/*
 * Zeitstrahl-Werkstatt · Klassenserver
 *
 * Start:  node server.js        (oder npm start, oder Doppelklick auf starten-windows.bat,
 *                               starten-mac.command bzw. starten-linux.sh)
 *         node server.js 9000   (anderer Port, nur für diesen Start)
 *
 *   Lehrkraft:  http://localhost:8080          an diesem Laptop
 *   Lehrer-PC:  http://<IP des Laptops>:8080/lehrkraft   mit Passwort, siehe unten
 *
 *         node server.js --passwort   Passwort für andere Geräte festlegen oder ändern
 *   iPads:      http://<IP des Laptops>:8080   öffnet die Schülerseite
 *
 * Port und Passwort stehen in einstellungen.txt. Die Datei legt der Server beim
 * ersten Start an, sie gehört nicht ins Repository.
 *
 * Ablauf: Die Lehrkraft gibt ein Thema und auf Wunsch Kategorien vor
 * (daten/aufgabe.json). Schülerinnen und Schüler bauen dazu auf dem iPad je einen
 * eigenen Zeitstrahl und speichern ihn hier (daten/abgaben). Mit einem kurzen
 * Code arbeiten sie später weiter.
 * Die Zeitstrahlen der Lehrkraft liegen zusätzlich je als eigene Datei in
 * daten/zeitstrahlen, dazu je Tag eine Kopie in daten/sicherungen (die letzten 14 bleiben).
 * Beim ersten Start fragt das Server-Fenster nach einem Passwort. Mit ihm kommt die
 * Lehrkraft auch von einem anderen Gerät im Netz in die Lehrkraft-Ansicht, z. B. vom
 * Lehrer-PC am Beamer oder wenn der Server ohne Bildschirm läuft. Gespeichert wird
 * nur ein Hash in einstellungen.txt.
 * Mit der Schulapp-Zentrale (Umgebungsvariable ZENTRALE_SCHLUESSEL) kommen
 * Lehrkräfte und Kinder mit einem Einmal-Schlüssel angemeldet an. Dann hat jede Klasse
 * einen eigenen Ordner (daten/klassen) und jede Lehrkraft eigene Zeitstrahlen
 * (daten/lehrkraefte). Siehe „Anmeldung über die Schulapp-Zentrale“ weiter unten.
 * Nichts verlässt diesen Laptop. Es werden keine Zusatzpakete benötigt.
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { exec } = require('node:child_process');
const { slug, str, cleanKategorien, validImage: imageData } = require('./js/gemeinsam.js'); // dieselben Hilfen wie im Browser

const ROOT = __dirname;
const DATA = path.join(ROOT, 'daten');
const ABGABEN = path.join(DATA, 'abgaben');
const ARCHIVE = path.join(DATA, 'archiv');
const TASK = path.join(DATA, 'aufgabe.json');
const TIMELINES = path.join(DATA, 'zeitstrahlen');
const DELETED = path.join(TIMELINES, 'geloescht');
const ORDER_FILE = '_reihenfolge.json';    // Reihenfolge und zuletzt gezeigter Zeitstrahl
const BACKUP_DAYS = path.join(DATA, 'sicherungen');
const KEEP_DAYS = 14;                    // so viele Tagessicherungen bleiben liegen
const SETTINGS_FILE = path.join(ROOT, 'einstellungen.txt'); // Port und Passwort-Hash

// Mit der Schulapp-Zentrale: Sie startet die Werkstatt mit einem eigenen Geheimnis. Dann
// kommen Lehrkräfte und Kinder mit einem Einmal-Schlüssel angemeldet an, jede Klasse hat
// einen eigenen Ordner (daten/klassen/<Klasse>) und jede Lehrkraft eigene Zeitstrahlen
// (daten/lehrkraefte/<Konto>). Ohne Geheimnis bleibt alles wie bisher.
// ZENTRALE_SCHLUESSEL gilt für alle Apps, der zweite Name kommt von einer älteren Zentrale.
const Z_SECRET = process.env.ZENTRALE_SCHLUESSEL || process.env.ZEITSTRAHL_ZENTRALE_SCHLUESSEL || '';
const ZENTRALE = Z_SECRET.length >= 32;
const KLASSEN_DIR = path.join(DATA, 'klassen');
const KONTEN_DIR = path.join(DATA, 'lehrkraefte');
const KONTEN_BACKUPS = path.join(BACKUP_DAYS, 'lehrkraefte');
const TAKEN_OVER = path.join(KONTEN_DIR, '_bisherige-uebernommen.txt');
const SAFE_ID = /^[A-Za-z0-9_-]{1,40}$/;   // Kennungen aus der Zentrale, auch als Ordnername
const STUDENT_COOKIE = 'zeitstrahl-schueler';

const args = process.argv.slice(2);
const OPEN_BROWSER = !args.includes('--kein-browser');
const ASK_PASSWORD = args.includes('--passwort');

// So sieht einstellungen.txt beim ersten Start aus. Die Zeile „passwort“
// ergänzt der Server, sobald das Passwort festgelegt ist.
const SETTINGS_TEMPLATE = `# Einstellungen für den Klassenserver der Zeitstrahl-Werkstatt
# Nach einer Änderung das Server-Fenster schließen und neu starten.

# Port, unter dem die Werkstatt erreichbar ist.
# Üblich sind Werte ab 1024, z. B. 8080 oder 8090.
# Die iPads öffnen dann z. B. 192.168.178.23:8080
port = 8080

# Passwort für die Lehrkraft-Ansicht an anderen Geräten, z. B. am Lehrer-PC.
# Hier steht nur ein Hash, nicht das Passwort selbst. „aus“ heißt: nur an diesem Laptop.
# Festlegen oder ändern: node server.js --passwort
`;

// Unter Windows verbietet der Schutz vor Ransomware („Überwachter Ordnerzugriff“) Node.js
// manchmal das Schreiben, z. B. in Dokumente. Node meldet das dann als EBADF oder EPERM.
const WINDOWS_HINT = process.platform === 'win32'
  ? '  Vielleicht erlaubt Windows Node.js nicht, in diesen Ordner zu schreiben. Dann in der Windows-Sicherheit\n'
    + '  unter Viren- & Bedrohungsschutz → Schutz vor Ransomware → Überwachter Ordnerzugriff Node.js zulassen.\n'
  : '';

function ensureSettingsFile() {
  if (fs.existsSync(SETTINGS_FILE)) return;
  try {
    fs.writeFileSync(SETTINGS_FILE, SETTINGS_TEMPLATE);
  } catch (e) {
    console.error(`einstellungen.txt ließ sich nicht anlegen: ${e.message}`);
    if (WINDOWS_HINT) console.error(WINDOWS_HINT);
  }
}

// Eine Einstellung setzen. Andere Zeilen und Kommentare bleiben, wie sie sind.
// Geschrieben wird erst in eine Zwischendatei, die dann umbenannt wird. So bleibt
// einstellungen.txt vollständig, auch wenn das Schreiben mittendrin scheitert.
function writeSetting(key, value) {
  let text = SETTINGS_TEMPLATE;
  try {
    text = fs.readFileSync(SETTINGS_FILE, 'utf8').replace(/^\uFEFF/, '');
  } catch (e) { /* Vorlage nehmen */ }
  const line = `${key} = ${value}`;
  const rx = new RegExp(`^\\s*${key}\\s*[=:].*$`, 'im');
  text = rx.test(text) ? text.replace(rx, line) : text.replace(/\s*$/, '\n') + line + '\n';
  const tmp = `${SETTINGS_FILE}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, text);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, SETTINGS_FILE);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* gab es nicht */ }
    throw e;
  }
}

// einstellungen.txt lesen: Zeilen wie „port = 8080“, # leitet Kommentare ein
function readSettings() {
  const out = {};
  let text = '';
  try {
    text = fs.readFileSync(SETTINGS_FILE, 'utf8').replace(/^\uFEFF/, '');
  } catch (e) {
    return out; // ohne Datei gelten die Standardwerte
  }
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.replace(/#.*$/, '').trim().match(/^([a-zäöü_-]+)\s*[=:]\s*(.+)$/i);
    if (m) out[m[1].toLowerCase()] = m[2].trim();
  }
  return out;
}

ensureSettingsFile();

// Vorrang: Startparameter (node server.js 9000) > Umgebungsvariable PORT > einstellungen.txt > 8080
function choosePort() {
  const raw = args.find((a) => /^\d+$/.test(a)) || process.env.PORT || readSettings().port || '8080';
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`\nDer Port „${raw}“ ist ungültig. Bitte in einstellungen.txt eine Zahl zwischen 1 und 65535 eintragen, am besten ab 1024, z. B.:  port = 8080\n`);
    process.exit(1);
  }
  return port;
}
const PORT = choosePort();
const withPort = (host) => (PORT === 80 ? host : `${host}:${PORT}`);

const MAX_SUBMISSION = 80 * 1024 * 1024; // ein Schüler-Zeitstrahl mit Bildern
const MAX_BACKUP = 200 * 1024 * 1024;    // Sicherung aller Zeitstrahlen der Lehrkraft
const MAX_ENTRIES = 80;                  // Ereignisse pro Schüler-Zeitstrahl
const MAX_IMAGE = 6 * 1024 * 1024;       // ein Bild als data:-URL
const RATE_LIMIT = 30;                   // Speichervorgänge pro Minute und Gerät
const CODE_TRIES = 10;                   // falsche Codes pro Minute und Gerät
const LOGIN_TRIES = 10;                  // falsche Passwörter pro Minute und Gerät
const MIN_PASSWORD = 6;                  // Mindestlänge des Passworts
const SESSION_HOURS = 12;                // so lange bleibt ein anderes Gerät angemeldet
const COOKIE = 'zeitstrahl-lehrkraft';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
};
const CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

/* ---------- Wer fragt? ---------- */

// Anfrage vom Laptop selbst, über localhost aufgerufen
function isLocal(req) {
  const addr = req.socket.remoteAddress || '';
  const fromHere = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  const host = (req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return fromHere && (host === 'localhost' || host === '127.0.0.1' || host === '::1');
}

// Lehrkraft = am Laptop selbst oder an einem anderen Gerät angemeldet (Passwort oder Zentrale).
// konto: Konto aus der Zentrale, leer = Passwort oder Laptop (mit Zentrale der Notzugang des Admins).
function whoTeaches(req) {
  const s = hasSession(req);
  if (s && s.z) return { konto: s.z.id, name: s.z.name, admin: s.z.rolle === 'admin', klassen: s.z.klassen };
  if (s || isLocal(req)) return { konto: '', name: '', admin: true, klassen: null };
  return null;
}
const isTeacher = (req) => !!whoTeaches(req);

// Schutz vor fremden Webseiten, die im Browser der Lehrkraft Anfragen auslösen könnten:
// Der eigene Kopf erzwingt beim Browser eine Rückfrage, die dieser Server nie erlaubt.
const teacherApi = (req) => isTeacher(req) && req.headers['x-zeitstrahl'] === 'lehrkraft';
const localApi = (req) => isLocal(req) && req.headers['x-zeitstrahl'] === 'lehrkraft';

/* ---------- Zugang von anderen Geräten (Lehrer-PC) ---------- */

// Angemeldete Geräte: Schlüssel im Cookie → { since, z }. z ist das Konto aus der Zentrale,
// null nach einer Anmeldung mit Passwort. Nach einem Neustart des Servers oder einem neuen
// Passwort melden sich alle Geräte neu an.
const sessions = new Map();
// Angemeldete Schüler-Geräte (nur mit Zentrale): Schlüssel → { since, rolle, klasse, kind, kinder }
const studentSessions = new Map();

function cookieValue(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

// Abgelaufene Anmeldungen entfernen, damit sie nicht mehr mitgezählt werden
function dropExpiredSessions() {
  for (const map of [sessions, studentSessions]) {
    for (const [token, s] of map) {
      if (Date.now() - s.since > SESSION_HOURS * 3600000) map.delete(token);
    }
  }
}

function sessionIn(map, req, name) {
  const token = cookieValue(req, name);
  const s = token && map.get(token);
  if (!s) return null;
  if (Date.now() - s.since > SESSION_HOURS * 3600000) {
    map.delete(token);
    return null;
  }
  return s;
}
const hasSession = (req) => sessionIn(sessions, req, COOKIE);
const studentSession = (req) => (ZENTRALE ? sessionIn(studentSessions, req, STUDENT_COOKIE) : null);

// Zeile „passwort“ in einstellungen.txt: „scrypt:<salt>:<hash>“, oder „aus“, wenn
// beim ersten Start bewusst kein Passwort gewählt wurde. Fehlt sie, fragt der Start.
const passwordDecided = () => 'passwort' in readSettings();

function readAccess() {
  const m = /^scrypt:([0-9a-f]{32}):([0-9a-f]{64})$/.exec(readSettings().passwort || '');
  return m ? { salt: m[1], hash: m[2] } : null;
}

const hashPassword = (pw, salt) => crypto.scryptSync(String(pw).normalize('NFC'), salt, 32).toString('hex');

function checkPassword(pw) {
  const a = readAccess();
  if (!a || typeof pw !== 'string' || !pw) return false;
  return crypto.timingSafeEqual(Buffer.from(hashPassword(pw, a.salt), 'hex'), Buffer.from(a.hash, 'hex'));
}

function accessInfo() {
  dropExpiredSessions();
  return { passwort: !!readAccess(), angemeldet: sessions.size };
}

function loginPage(res, hinweis) {
  let html;
  try {
    html = fs.readFileSync(path.join(ROOT, 'anmelden.html'), 'utf8');
  } catch (e) {
    return send(res, 500, 'anmelden.html fehlt');
  }
  const text = !readAccess()
    ? 'Es ist noch kein Passwort festgelegt. Dafür den Server einmal mit „node server.js --passwort“ starten.'
    : hinweis === 'falsch' ? 'Das Passwort stimmt nicht.'
      : hinweis === 'gesperrt' ? 'Zu viele falsche Versuche. Bitte eine Minute warten.'
        : hinweis === 'abgemeldet' ? 'Abgemeldet.' : '';
  html = html.replace('<!--hinweis-->', text ? `<p class="login-msg" role="alert">${escHtml(text)}</p>` : '');
  html = html.replace('<!--zentrale-->', ZENTRALE
    ? '<p class="login-lead">Lehrkräfte öffnen die Werkstatt über die Schulapp-Zentrale. Das Passwort hier ist der Notzugang für den Admin.</p>'
    : '');
  send(res, 200, html, TYPES['.html']);
}

const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function login(req, res) {
  const back = (hinweis) => {
    res.writeHead(303, { Location: '/lehrkraft' + (hinweis ? '?hinweis=' + hinweis : ''), 'Cache-Control': 'no-store' });
    res.end();
  };
  if (tooManyWrongLogins(req, false)) return back('gesperrt');
  const pw = new URLSearchParams(await readBody(req, 4096)).get('passwort');
  if (!checkPassword(pw)) {
    tooManyWrongLogins(req);
    console.log(`${time()}  Falsches Passwort für die Lehrkraft-Ansicht, von ${req.socket.remoteAddress}`);
    return back('falsch');
  }
  dropExpiredSessions();
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { since: Date.now(), z: null });
  console.log(`${time()}  Lehrkraft-Ansicht geöffnet von ${req.socket.remoteAddress}`);
  res.writeHead(303, {
    Location: '/lehrkraft',
    'Set-Cookie': `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict`,
    'Cache-Control': 'no-store',
  });
  res.end();
}

function logout(req, res) {
  sessions.delete(cookieValue(req, COOKIE));
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`,
    'Cache-Control': 'no-store',
  });
  res.end('{"ok":true}');
}

// Virtuelle Adapter (VirtualBox, VMware, Hyper-V/WSL, Docker, VPN, Bluetooth) und der
// Windows-Hotspot („LAN-Verbindung* 10“, 192.168.137.x) sind für die iPads nicht gedacht.
const VIRTUAL_ADAPTER = /virtualbox|vbox|vmware|vmnet|vethernet|hyper-v|wsl|docker|^br-|virbr|^veth|bluetooth|tailscale|zerotier|wireguard|^utun|^tun|^tap|^awdl|^llw|^bridge|\*\s*\d+$/i;
// Windows nennt manche virtuellen Adapter nur „Ethernet 2“, sie sind dann an der
// Hardware-Adresse erkennbar: VirtualBox 0a:00:27/08:00:27, VMware 00:50:56/00:0c:29, Hyper-V 00:15:5d.
const VIRTUAL_MAC = /^(0a:00:27|08:00:27|00:50:56|00:0c:29|00:05:69|00:1c:14|00:15:5d|02:42)/i;
const isRealAdapter = (a) => !VIRTUAL_ADAPTER.test(a.name) && !VIRTUAL_MAC.test(a.mac || '') && !/^192\.168\.137\./.test(a.ip);

function lanAddresses() {
  const all = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) all.push({ name, ip: a.address, mac: a.mac });
    }
  }
  // Nur echte WLAN- und LAN-Adapter. Bleibt keiner übrig, lieber alle zeigen als keine.
  const real = all.filter(isRealAdapter);
  const out = (real.length ? real : all).map((a) => a.ip);
  // Private Heim- und Schulnetze zuerst
  const rank = (ip) => (/^192\.168\./.test(ip) ? 0 : /^10\./.test(ip) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  return out.sort((a, b) => rank(a) - rank(b));
}

/* ---------- Antworten ---------- */

function send(res, status, body, type) {
  res.writeHead(status, {
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': CSP,
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}
const sendJson = (res, status, obj) => send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8');

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('Die Daten sind zu groß.'), { status: 413 }));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req, limit) {
  const text = await readBody(req, limit);
  try {
    return JSON.parse(text);
  } catch (e) {
    throw Object.assign(new Error('Die Daten sind beschädigt.'), { status: 400 });
  }
}

/* ---------- Dateien ausliefern ---------- */

const PUBLIC_DIRS = new Set(['css', 'js', 'fonts']);

async function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch (e) {
    return send(res, 400, 'Ungültige Adresse');
  }
  if (rel === '' || rel === 'index.html') {
    if (!isLocal(req)) {
      // iPads landen immer auf der Schülerseite, angemeldete Geräte in der Lehrkraft-Ansicht
      res.writeHead(302, { Location: hasSession(req) ? '/lehrkraft' : '/beitrag.html' });
      return res.end();
    }
    rel = 'index.html';
  }
  // Erst den Pfad auflösen, dann prüfen: „css/../server.js“ ist server.js
  const file = path.resolve(ROOT, rel);
  const parts = path.relative(ROOT, file).split(path.sep);
  const allowed = (parts.length === 1 && ['index.html', 'beitrag.html', 'zentrale.html'].includes(parts[0]))
    || (parts.length >= 2 && PUBLIC_DIRS.has(parts[0]));
  if (!allowed || !file.startsWith(ROOT + path.sep) || !TYPES[path.extname(file)]) {
    return send(res, 404, 'Nicht gefunden');
  }
  return sendFile(res, file);
}

async function sendFile(res, file) {
  try {
    const data = await fsp.readFile(file);
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)],
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': CSP,
      'Referrer-Policy': 'no-referrer',
    });
    res.end(data);
  } catch (e) {
    send(res, 404, 'Nicht gefunden');
  }
}

/* ---------- Hilfen ---------- */

const validImage = (s) => imageData(s) && s.length <= MAX_IMAGE;
const time = () => new Date().toLocaleTimeString('de-DE');

// Erst in eine eigene Zwischendatei schreiben, dann umbenennen. So liegt immer eine
// vollständige Datei da, auch wenn zwei Anfragen gleichzeitig dieselbe Datei schreiben.
async function writeAtomic(file, text) {
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, text);
    await fsp.rename(tmp, file);
  } catch (e) {
    await fsp.unlink(tmp).catch(() => {});
    throw e;
  }
}

// Zwischendateien, die bei einem Absturz mitten im Schreiben liegen geblieben sind
function removeTmp(dir) {
  try {
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.tmp')) fs.unlinkSync(path.join(dir, f));
  } catch (e) { /* Ordner gibt es noch nicht */ }
}

// Arbeitsschritte mit demselben Schlüssel nacheinander ausführen. Sonst liest z. B.
// die Rückmeldung der Lehrkraft einen Zeitstrahl, während die Gruppe ihn gerade
// speichert, und schreibt danach den alten Stand zurück.
const queues = new Map();
function oneAfterAnother(key, fn) {
  const job = (queues.get(key) || Promise.resolve()).then(fn);
  const tail = job.catch(() => {});
  queues.set(key, tail);
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return job;
}

// Zählt Anfragen je Gerät in der letzten Minute
function limiter(max) {
  const seen = new Map();
  return (req, count = true) => {
    const key = req.socket.remoteAddress || '?';
    const now = Date.now();
    const list = (seen.get(key) || []).filter((t) => now - t < 60000);
    if (count) list.push(now);
    seen.set(key, list);
    return list.length > max;
  };
}
const tooManySaves = limiter(RATE_LIMIT);
const tooManyWrongCodes = limiter(CODE_TRIES);
const tooManyWrongLogins = limiter(LOGIN_TRIES);

/* ---------- Klassen und Lehrkräfte: wo was liegt ---------- */

// Eine Klasse: ihr Thema (aufgabe.json), die Zeitstrahlen der Gruppen (abgaben) und
// gelöschte Abgaben (archiv). Ohne Zentrale gibt es genau eine, direkt in daten/.
// Mit Zentrale liegt jede Klasse in daten/klassen/<Klasse>; daten/ selbst sind dann die
// „bisherigen Daten“, die nur der Admin sieht.
function makeKlasse(id, dir) {
  return {
    id, dir, name: '',
    task: path.join(dir, 'aufgabe.json'),
    abgaben: path.join(dir, 'abgaben'),
    archiv: path.join(dir, 'archiv'),
    index: new Map(), // Übersicht im Speicher, damit die Lehrkraft-Ansicht nicht ständig alle Bilder liest
  };
}
const LEGACY = makeKlasse('', DATA);
const klassen = new Map();

// Die Klasse zu einer Kennung aus der Zentrale. Der Name kommt mit jedem Schlüssel und
// steht in klasse.json, damit der Notzugang die Klassen auch ohne Zentrale benennen kann.
function klasseCtx(id, name) {
  if (!id) return LEGACY;
  if (!SAFE_ID.test(id)) return null;
  let k = klassen.get(id);
  if (!k) {
    k = makeKlasse(id, path.join(KLASSEN_DIR, id));
    try { k.name = str(JSON.parse(fs.readFileSync(path.join(k.dir, 'klasse.json'), 'utf8')).name, 60); } catch (e) { /* neu */ }
    removeTmp(k.abgaben);
    loadIndex(k);
    klassen.set(id, k);
  }
  const n = str(name, 60);
  if (n && n !== k.name) {
    k.name = n;
    try {
      fs.mkdirSync(k.dir, { recursive: true });
      fs.writeFileSync(path.join(k.dir, 'klasse.json'), JSON.stringify({ id, name: n }));
    } catch (e) { /* Name ist nur zum Anzeigen */ }
  }
  return k;
}

// Alle Klassen, die schon einmal da waren (für den Notzugang)
function diskKlassen() {
  let names = [];
  try { names = fs.readdirSync(KLASSEN_DIR); } catch (e) { return []; }
  return names.filter((id) => SAFE_ID.test(id)).map((id) => klasseCtx(id))
    .map((k) => ({ id: k.id, name: k.name || k.id })).sort((a, b) => a.name.localeCompare(b.name, 'de'));
}

// Die eigenen Zeitstrahlen einer Lehrkraft, je Zeitstrahl eine Datei, dazu Tageskopien.
// Ohne Zentrale (und beim Notzugang) die in daten/zeitstrahlen.
const BOOT = Date.now().toString(36);
function makeStore(id, dir, backups) {
  return {
    id, dir, backups,
    deleted: path.join(dir, 'geloescht'),
    files: new Map(), // id → { datei, hash }: welche Datei gehört zu welchem Zeitstrahl, wie sah sie zuletzt aus
    // Stand der Zeitstrahlen. Er ändert sich mit jeder gespeicherten Änderung. Bearbeiten
    // Laptop und Lehrer-PC gleichzeitig, schickt jedes Gerät den Stand mit, auf dem seine
    // Änderung beruht. Passt er nicht mehr, lädt das Gerät erst den neuen Stand.
    standNr: 0,
    stand: `${BOOT}-0`,
    lastOrder: null,
    // Speichervorgänge nacheinander abarbeiten, damit sich zwei nicht in die Quere kommen
    queue: Promise.resolve(),
  };
}
const LEGACY_STORE = makeStore('', TIMELINES, BACKUP_DAYS);
const stores = new Map();

function storeCtx(konto) {
  if (!konto) return LEGACY_STORE;
  let s = stores.get(konto);
  if (!s) {
    s = makeStore(konto, path.join(KONTEN_DIR, konto, 'zeitstrahlen'), path.join(KONTEN_BACKUPS, konto));
    removeTmp(s.dir);
    loadTimelines(s);
    stores.set(konto, s);
  }
  return s;
}

// Beim ersten Admin aus der Zentrale: die bisherigen Zeitstrahlen einmal in sein Konto kopieren.
// Das Original in daten/zeitstrahlen bleibt liegen (Notzugang).
function takeOverLegacy(konto) {
  if (fs.existsSync(TAKEN_OVER)) return;
  let names = [];
  try { names = fs.readdirSync(TIMELINES).filter((f) => f.endsWith('.json')); } catch (e) { /* keine */ }
  try {
    if (names.length) {
      const target = path.join(KONTEN_DIR, konto, 'zeitstrahlen');
      fs.mkdirSync(target, { recursive: true });
      for (const f of names) {
        if (!fs.existsSync(path.join(target, f))) fs.copyFileSync(path.join(TIMELINES, f), path.join(target, f));
      }
    }
    fs.mkdirSync(KONTEN_DIR, { recursive: true });
    fs.writeFileSync(TAKEN_OVER, `${konto}\n${new Date().toISOString()}\n`);
    stores.delete(konto);
    if (names.length) console.log(`${time()}  Bisherige Zeitstrahlen in das Admin-Konto kopiert (${names.filter((f) => f !== ORDER_FILE).length})`);
  } catch (e) {
    console.error(`${time()}  Bisherige Zeitstrahlen ließen sich nicht kopieren: ${e.message}`);
  }
}

/* ---------- Aufgabe: das Thema der Lehrkraft ---------- */

async function readTask(k) {
  try {
    const d = JSON.parse(await fsp.readFile(k.task, 'utf8'));
    return {
      thema: str(d.thema, 140), auftrag: str(d.auftrag, 1000), kategorien: cleanKategorien(d.kategorien),
      gesperrt: d.gesperrt === true, freigabe: str(d.freigabe, 100), freigabeVon: str(d.freigabeVon, 40),
    };
  } catch (e) {
    return { thema: '', auftrag: '', kategorien: [], gesperrt: false, freigabe: '', freigabeVon: '' };
  }
}

// Was die Schülerseite sieht: ohne die Kennung der Lehrkraft
const publicTask = ({ freigabeVon, ...t }) => t;
// Was die Lehrkraft sieht: ob der freigegebene Zeitstrahl ihr eigener ist
const teacherTask = (t, store) => ({ ...publicTask(t), freigabeEigen: !t.freigabe || t.freigabeVon === store.id });

async function saveTask(req, res, k, store) {
  const d = await readJson(req, 64 * 1024);
  const alt = await readTask(k);
  // Was nicht mitgeschickt wird, bleibt, wie es ist (z. B. nur das Schloss umlegen)
  const neu = (key, clean) => (d[key] === undefined ? alt[key] : clean(d[key]));
  const task = {
    thema: neu('thema', (v) => str(v, 140)),
    auftrag: neu('auftrag', (v) => str(v, 1000)),
    kategorien: neu('kategorien', cleanKategorien),
    gesperrt: neu('gesperrt', (v) => v === true),
    freigabe: neu('freigabe', (v) => str(v, 100)),
    // Der freigegebene Zeitstrahl gehört der Lehrkraft, die ihn freigibt
    freigabeVon: d.freigabe === undefined ? alt.freigabeVon : store.id,
    aktualisiert: new Date().toISOString(),
  };
  const nurSperre = d.thema === undefined && d.auftrag === undefined && d.kategorien === undefined;
  await fsp.mkdir(k.dir, { recursive: true });
  await writeAtomic(k.task, JSON.stringify(task));
  const wo = k.id ? ` (${k.name || k.id})` : '';
  if (d.freigabe !== undefined && task.freigabe !== alt.freigabe) {
    const t = task.freigabe && store.files.has(task.freigabe) ? readTimelineFile(store, task.freigabe) : null;
    console.log(`${time()}  ${t ? `Für die Schüler sichtbar: „${t.name}“` : 'Kein Zeitstrahl mehr für die Schüler sichtbar'}${wo}`);
  }
  if (d.gesperrt !== undefined && task.gesperrt !== alt.gesperrt && nurSperre) {
    console.log(`${time()}  ${task.gesperrt ? 'Abgabe beendet' : 'Bearbeiten wieder erlaubt'}: „${task.thema || '(ohne Thema)'}“${wo}`);
  } else if (!nurSperre) {
    console.log(`${time()}  Thema vorgegeben: „${task.thema || '(frei wählbar)'}“`
      + (task.kategorien.length ? `, Kategorien: ${task.kategorien.join(', ')}` : '') + wo);
  }
  sendJson(res, 200, teacherTask(task, store));
}

/* ---------- Schüler-Zeitstrahlen ---------- */

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // ohne I, O, 0, 1: leicht zu verwechseln
const ID_RX = /^[a-f0-9]{16}$/;
const CODE_RX = /^[A-HJ-NP-Z2-9]{5}$/;
const newCode = () => [...crypto.randomBytes(5)].map((b) => CODE_CHARS[b % CODE_CHARS.length]).join('');

// Lesbarer Dateiname, z. B. reformation-lena-und-tom-K7M2X.json
const abgabeFile = (a) => `${slug(a.thema)}-${slug(a.von)}-${a.code}.json`;

function summary(a, datei) {
  return {
    id: a.id,
    datei,
    code: a.code,
    thema: a.thema,
    titel: a.titel,
    von: a.von,
    // Mit Namensliste der Klasse: wer zur Gruppe gehört (Kennungen der Kinder)
    mitglieder: Array.isArray(a.mitglieder) ? a.mitglieder.filter((m) => typeof m === 'string') : [],
    status: a.status,
    rueckmeldung: str(a.rueckmeldung, 1000),
    anzahl: a.eintraege.length,
    bilder: a.eintraege.filter((e) => e.bild).length,
    erstellt: a.erstellt,
    aktualisiert: a.aktualisiert,
  };
}

function loadIndex(k) {
  let names = [];
  try {
    names = fs.readdirSync(k.abgaben).filter((f) => f.endsWith('.json'));
  } catch (e) {
    return; // noch keine Abgaben
  }
  for (const f of names) {
    try {
      const a = JSON.parse(fs.readFileSync(path.join(k.abgaben, f), 'utf8'));
      if (!ID_RX.test(a.id) || !CODE_RX.test(a.code) || !Array.isArray(a.eintraege)) continue;
      k.index.set(a.id, summary(a, f));
    } catch (e) { /* unlesbare Datei überspringen */ }
  }
}

function cleanEntries(list) {
  return (Array.isArray(list) ? list : [])
    .slice(0, MAX_ENTRIES)
    .filter((b) => b && typeof b === 'object')
    .map((b) => ({
      datum: str(b.datum, 80),
      titel: str(b.titel, 200),
      kategorie: str(b.kategorie, 60),
      beschreibung: str(b.beschreibung, 2000),
      bildquelle: str(b.bildquelle, 300),
      bild: validImage(b.bild) ? b.bild : '',
    }))
    .filter((e) => e.titel && e.datum);
}

// „Mia“, „Mia und Ben“, „Mia, Ben und Ida“
const namesText = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} und ${list[list.length - 1]}`);

// Ein angemeldetes Kind wählt die Gruppe aus der Namensliste der Klasse. Es gehört immer selbst dazu.
function groupOf(s, wanted) {
  const ids = new Set((Array.isArray(wanted) ? wanted : []).filter((x) => typeof x === 'string'));
  ids.add(s.kind.id);
  const members = s.kinder.filter((c) => ids.has(c.id)).slice(0, 12);
  if (!members.some((c) => c.id === s.kind.id)) members.unshift(s.kind);
  return members;
}

// Neu anlegen oder – mit passendem Code oder als Mitglied der Gruppe – aktualisieren
async function saveAbgabe(req, res, k, s) {
  if (tooManySaves(req)) return sendJson(res, 429, { fehler: 'Zu viele Speichervorgänge. Bitte kurz warten.' });
  const d = await readJson(req, MAX_SUBMISSION);
  if ((await readTask(k)).gesperrt) {
    return sendJson(res, 423, { gesperrt: true, fehler: 'Die Lehrkraft hat die Abgabe beendet. Ihr könnt gerade nichts mehr speichern.' });
  }
  const group = s && s.kind ? groupOf(s, d.mitglieder) : null;
  const von = group ? str(namesText(group.map((c) => c.name)), 120) : str(d.von, 120);
  const eintraege = cleanEntries(d.eintraege);
  if (!von) return sendJson(res, 400, { fehler: 'Bitte bei „Erstellt von“ eure Vornamen eintragen.' });
  if (!eintraege.length) return sendJson(res, 400, { fehler: 'Der Zeitstrahl hat noch kein vollständiges Ereignis.' });
  // Neue Zeitstrahlen einer Klasse kommen gemeinsam in eine Schlange, damit zwei nie denselben Code bekommen
  const key = `${k.id}/${typeof d.id === 'string' ? d.id : ''}`;
  return oneAfterAnother(key, () => storeAbgabe(res, k, s, d, von, group, eintraege));
}

async function storeAbgabe(res, k, s, d, von, group, eintraege) {
  let old = null;
  if (typeof d.id === 'string' && k.index.has(d.id)) {
    old = k.index.get(d.id);
    const member = s && s.kind && old.mitglieder.includes(s.kind.id);
    if (!member && old.code !== d.code) return sendJson(res, 403, { fehler: 'Der Code passt nicht zu diesem Zeitstrahl.' });
  } else if (typeof d.id === 'string' && d.id) {
    // Die Lehrkraft hat den Zeitstrahl gelöscht. Nicht still mit neuem Code wieder anlegen:
    // Das iPad fragt die Gruppe und schickt ihn dann ohne Kennung als neuen.
    return sendJson(res, 410, { geloescht: true, fehler: 'Eure Lehrkraft hat diesen Zeitstrahl gelöscht.' });
  }
  const codes = new Set([...k.index.values()].map((x) => x.code));
  let code = old ? old.code : newCode();
  while (!old && codes.has(code)) code = newCode();
  const task = await readTask(k);
  const now = new Date().toISOString();
  const abgabe = {
    id: old ? old.id : crypto.randomBytes(8).toString('hex'),
    code,
    // Das Thema legt die Lehrkraft fest; nur ohne Vorgabe gilt das der Schüler
    thema: old ? old.thema : task.thema || str(d.thema, 140) || 'Ohne Thema',
    titel: str(d.titel, 140),
    von,
    ...(group ? { mitglieder: group.map((c) => c.id) } : old && old.mitglieder.length ? { mitglieder: old.mitglieder } : {}),
    status: d.status === 'abgegeben' ? 'abgegeben' : 'entwurf',
    rueckmeldung: old ? old.rueckmeldung || '' : '',
    erstellt: old ? old.erstellt : now,
    aktualisiert: now,
    eintraege,
  };
  await fsp.mkdir(k.abgaben, { recursive: true });
  const datei = abgabeFile(abgabe);
  await writeAtomic(path.join(k.abgaben, datei), JSON.stringify(abgabe));
  // Haben sich die Namen geändert, heißt auch die Datei anders
  if (old && old.datei !== datei) await fsp.unlink(path.join(k.abgaben, old.datei)).catch(() => {});
  k.index.set(abgabe.id, summary(abgabe, datei));
  const what = abgabe.status === 'abgegeben' ? 'Abgegeben' : 'Zwischengespeichert';
  const wo = k.id ? `, ${k.name || k.id}` : '';
  console.log(`${time()}  ${what}: „${abgabe.titel || abgabe.thema}“ von ${von} (${eintraege.length} Ereignisse, Code ${code}${wo})`);
  sendJson(res, 200, {
    id: abgabe.id, code, thema: abgabe.thema, status: abgabe.status, aktualisiert: now,
    ...(group ? { von, mitglieder: abgabe.mitglieder } : {}), // die Gruppe stellt der Server zusammen
  });
}

async function sendAbgabe(res, k, id) {
  try {
    if (!k.index.has(id)) throw new Error();
    send(res, 200, await fsp.readFile(path.join(k.abgaben, k.index.get(id).datei), 'utf8'), 'application/json; charset=utf-8');
  } catch (e) {
    sendJson(res, 404, { fehler: 'Diesen Zeitstrahl gibt es nicht mehr.' });
  }
}

// Zeitstrahl zu einem Code suchen. Falsche Codes zählen, damit niemand Codes durchprobiert.
// Liefert null, wenn die Antwort schon geschickt ist.
function findByCode(req, res, k, raw) {
  if (tooManyWrongCodes(req, false)) {
    sendJson(res, 429, { fehler: 'Zu viele falsche Codes. Bitte eine Minute warten.' });
    return null;
  }
  const code = String(raw).toUpperCase();
  const hit = CODE_RX.test(code) ? [...k.index.values()].find((x) => x.code === code) : null;
  if (!hit) {
    tooManyWrongCodes(req);
    sendJson(res, 404, { fehler: 'Zu diesem Code gibt es keinen Zeitstrahl. Bitte den Code prüfen.' });
  }
  return hit;
}

// Ein angemeldetes Kind öffnet die Zeitstrahlen seiner Gruppen ohne Code
function findOwn(res, k, s, id) {
  const hit = k.index.get(id);
  if (!hit || !hit.mitglieder.includes(s.kind.id)) {
    sendJson(res, 404, { fehler: 'Diesen Zeitstrahl gibt es nicht mehr.' });
    return null;
  }
  return hit;
}

function listOwn(res, k, s) {
  const list = [...k.index.values()].filter((a) => a.mitglieder.includes(s.kind.id))
    .sort((a, b) => b.aktualisiert.localeCompare(a.aktualisiert))
    .map(({ id, thema, titel, von, status, anzahl, aktualisiert }) => ({ id, thema, titel, von, status, anzahl, aktualisiert }));
  sendJson(res, 200, { abgaben: list });
}

// Schüler holen ihren Zeitstrahl mit dem Code zurück, um weiterzuarbeiten
async function loadByCode(req, res, k, raw) {
  const hit = findByCode(req, res, k, raw);
  if (hit) await sendAbgabe(res, k, hit.id);
}

// Die Lehrkraft schreibt der Gruppe eine kurze Rückmeldung. Die Gruppe sieht sie
// auf der Schülerseite, sobald sie mit ihrem Code arbeitet.
async function saveRueckmeldung(req, res, k, id) {
  const d = await readJson(req, 64 * 1024);
  return oneAfterAnother(`${k.id}/${id}`, () => storeRueckmeldung(res, k, id, str(d.rueckmeldung, 1000)));
}

async function storeRueckmeldung(res, k, id, text) {
  if (!k.index.has(id)) return sendJson(res, 404, { fehler: 'Diesen Zeitstrahl gibt es nicht mehr.' });
  const datei = k.index.get(id).datei;
  const file = path.join(k.abgaben, datei);
  let abgabe;
  try {
    abgabe = JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (e) {
    return sendJson(res, 404, { fehler: 'Diesen Zeitstrahl gibt es nicht mehr.' });
  }
  abgabe.rueckmeldung = text;
  await writeAtomic(file, JSON.stringify(abgabe));
  k.index.set(id, summary(abgabe, datei));
  console.log(`${time()}  Rückmeldung für „${abgabe.titel || abgabe.thema}“ von ${abgabe.von}: ${text ? `„${text}“` : '(entfernt)'}`);
  sendJson(res, 200, { ok: true, rueckmeldung: text });
}

// Kurzer Stand für die Schülerseite: Ist die Abgabe beendet? Gibt es eine Rückmeldung?
async function sendStand(res, k, hit) {
  const task = await readTask(k);
  sendJson(res, 200, { status: hit.status, aktualisiert: hit.aktualisiert, rueckmeldung: hit.rueckmeldung || '', gesperrt: task.gesperrt });
}

const archiveAbgabe = (res, k, id) => oneAfterAnother(`${k.id}/${id}`, () => moveToArchive(res, k, id));

async function moveToArchive(res, k, id) {
  await fsp.mkdir(k.archiv, { recursive: true });
  const a = k.index.get(id);
  try {
    const taken = new Set(await fsp.readdir(k.archiv));
    await fsp.rename(path.join(k.abgaben, a.datei), path.join(k.archiv, freeName(a.datei.replace(/\.json$/, ''), taken)));
  } catch (e) { /* schon entfernt */ }
  k.index.delete(id);
  sendJson(res, 200, { ok: true });
}

/* ---------- Zeitstrahlen der Lehrkraft: je Zeitstrahl eine Datei ---------- */

// Freier Dateiname in einem Ordner: name.json, sonst name-2.json, name-3.json …
function freeName(base, taken) {
  let name = base + '.json';
  for (let i = 2; taken.has(name); i++) name = `${base}-${i}.json`;
  return name;
}

const hashOf = (text) => crypto.createHash('sha1').update(text).digest('hex');

// Inhalt einer Einzeldatei. Sie lässt sich in der Lehrkraft-Ansicht über „Datei → Öffnen“ einlesen.
function timelineFile(t) {
  return JSON.stringify({
    typ: 'zeitstrahl-sicherung',
    version: 1,
    timelines: [{ id: t.id, name: t.name, source: t.source, images: t.images && typeof t.images === 'object' ? t.images : {} }],
  });
}

function readTimelines(s) {
  const list = [];
  let names = [];
  try {
    names = fs.readdirSync(s.dir).filter((f) => f.endsWith('.json') && f !== ORDER_FILE);
  } catch (e) {
    return list; // noch keine Zeitstrahlen
  }
  for (const datei of names) {
    try {
      const text = fs.readFileSync(path.join(s.dir, datei), 'utf8');
      const t = JSON.parse(text).timelines[0];
      if (!t || typeof t.id !== 'string' || typeof t.name !== 'string' || typeof t.source !== 'string') continue;
      if (s.files.has(t.id)) continue; // doppelte Kennung: erste Datei gilt
      s.files.set(t.id, { datei, hash: hashOf(text) });
      list.push(t);
    } catch (e) { /* unlesbare Datei überspringen */ }
  }
  return list;
}

function readOrder(s) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(s.dir, ORDER_FILE), 'utf8'));
    return { activeId: typeof o.activeId === 'string' ? o.activeId : '', reihenfolge: Array.isArray(o.reihenfolge) ? o.reihenfolge : [] };
  } catch (e) {
    return { activeId: '', reihenfolge: [] };
  }
}

function loadTimelines(s) {
  readTimelines(s);
  s.lastOrder = readOrder(s).reihenfolge.join();
}

async function loadBackup(res, s) {
  await s.queue; // erst fertig speichern, dann lesen
  s.files.clear();
  const list = readTimelines(s);
  if (!list.length) return sendJson(res, 200, { leer: true, stand: s.stand }); // noch keine Sicherung vorhanden
  const { activeId, reihenfolge } = readOrder(s);
  const pos = (t) => {
    const i = reihenfolge.indexOf(t.id);
    return i < 0 ? Infinity : i;
  };
  list.sort((a, b) => pos(a) - pos(b) || a.name.localeCompare(b.name, 'de'));
  sendJson(res, 200, { app: 'zeitstrahl-werkstatt', activeId, stand: s.stand, timelines: list });
}

// Speichert nur, was sich geändert hat. Umbenannte Zeitstrahlen bekommen einen
// neuen Dateinamen, gelöschte wandern nach daten/zeitstrahlen/geloescht.
async function writeTimelines(s, d) {
  await fsp.mkdir(s.dir, { recursive: true });
  const list = d.timelines.filter((t) => t && typeof t.id === 'string' && t.id
    && typeof t.name === 'string' && typeof t.source === 'string');
  const keep = new Set(list.map((t) => t.id));
  let changed = false;
  const before = async () => {
    if (!changed) { changed = true; await keepDailyCopy(s); }
  };

  // Gelöschte Zeitstrahlen zuerst beiseitelegen, dann ist ihr Dateiname wieder frei
  for (const [id, f] of [...s.files]) {
    if (keep.has(id)) continue;
    await before();
    await fsp.mkdir(s.deleted, { recursive: true });
    const gone = new Set(await fsp.readdir(s.deleted));
    try {
      await fsp.rename(path.join(s.dir, f.datei), path.join(s.deleted, freeName(f.datei.replace(/\.json$/, ''), gone)));
    } catch (e) { /* schon weg */ }
    s.files.delete(id);
  }

  // Dateien behalten ihren Namen, solange der Titel dazu passt
  const taken = new Set();
  const wanted = new Map();
  for (const t of list) {
    const f = s.files.get(t.id);
    if (f && new RegExp(`^${slug(t.name)}(-\\d+)?\\.json$`).test(f.datei)) {
      wanted.set(t.id, f.datei);
      taken.add(f.datei);
    }
  }
  // Umbenannte belegen ihren alten Namen noch, bis die neue Datei geschrieben ist
  for (const [id, f] of s.files) if (!wanted.has(id)) taken.add(f.datei);
  for (const t of list) {
    if (wanted.has(t.id)) continue;
    const datei = freeName(slug(t.name), taken);
    taken.add(datei);
    wanted.set(t.id, datei);
  }

  for (const t of list) {
    const text = timelineFile(t);
    const hash = hashOf(text);
    const f = s.files.get(t.id);
    const datei = wanted.get(t.id);
    if (f && f.hash === hash && f.datei === datei) continue;
    await before();
    await writeAtomic(path.join(s.dir, datei), text);
    if (f && f.datei !== datei) await fsp.unlink(path.join(s.dir, f.datei)).catch(() => {});
    s.files.set(t.id, { datei, hash });
  }
  const order = list.map((t) => t.id);
  await writeAtomic(path.join(s.dir, ORDER_FILE), JSON.stringify({
    activeId: typeof d.activeId === 'string' ? d.activeId : '',
    reihenfolge: order,
  }));
  // Nur ein anderer gezeigter Zeitstrahl ist keine Änderung für die anderen Geräte
  if (changed || order.join() !== s.lastOrder) s.stand = `${BOOT}-${++s.standNr}`;
  s.lastOrder = order.join();
}

async function saveBackup(req, res, s) {
  const text = await readBody(req, MAX_BACKUP);
  let d;
  try {
    d = JSON.parse(text);
    if (!d || !Array.isArray(d.timelines)) throw new Error();
  } catch (e) {
    return sendJson(res, 400, { fehler: 'Ungültige Sicherung.' });
  }
  const job = s.queue.then(() => {
    // Ohne mitgeschickten Stand (die Seite hat noch nichts vom Server geladen) wird einfach gespeichert
    if (typeof d.stand === 'string' && d.stand !== s.stand) return false;
    return writeTimelines(s, d).then(() => true);
  });
  s.queue = job.catch(() => {});
  try {
    if (!(await job)) return sendJson(res, 409, { fehler: 'Auf einem anderen Gerät wurde inzwischen etwas geändert.', stand: s.stand });
    sendJson(res, 200, { ok: true, stand: s.stand });
  } catch (e) {
    console.error(`${time()}  Speichern der Zeitstrahlen fehlgeschlagen: ${e.message}`);
    sendJson(res, 500, { fehler: 'Speichern auf dem Laptop hat nicht geklappt.' });
  }
}

/* ---------- Freigegebener Zeitstrahl für die Schülerseite ---------- */

function readTimelineFile(s, id) {
  const f = s.files.get(id);
  if (!f) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(s.dir, f.datei), 'utf8')).timelines[0];
  } catch (e) {
    return null;
  }
}

// Die iPads fragen alle 20 s nach. Ist der Zeitstrahl unverändert (gleiche Prüfsumme),
// geht nur eine kurze Antwort zurück, damit Bilder nicht ständig neu übertragen werden.
// Der Zeitstrahl kommt aus den eigenen Zeitstrahlen der Lehrkraft, die ihn freigegeben hat.
async function sendFreigabe(res, k, known) {
  const { freigabe, freigabeVon } = await readTask(k);
  const s = !freigabeVon ? LEGACY_STORE : ZENTRALE && SAFE_ID.test(freigabeVon) ? storeCtx(freigabeVon) : null;
  if (!s) return sendJson(res, 200, { leer: true });
  await s.queue; // erst fertig speichern
  const f = freigabe && s.files.get(freigabe);
  const t = f && readTimelineFile(s, freigabe);
  if (!t) return sendJson(res, 200, { leer: true });
  if (known === f.hash) return sendJson(res, 200, { unveraendert: true, hash: f.hash });
  sendJson(res, 200, { hash: f.hash, name: t.name, source: t.source, images: t.images && typeof t.images === 'object' ? t.images : {} });
}

// Lokales Datum als 2026-10-04
function dayName(d) {
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}

// Vor der ersten Änderung eines Tages wird der bisherige Stand als Tageskopie
// abgelegt (daten/sicherungen/2026-10-04/, für Konten aus der Zentrale unter
// daten/sicherungen/lehrkraefte/<Konto>/). So lässt sich ein versehentlich
// gelöschter oder veränderter Zeitstrahl zurückholen (Datei → Öffnen).
async function keepDailyCopy(s) {
  const target = path.join(s.backups, dayName(new Date()));
  if (fs.existsSync(target)) return; // heute schon gesichert
  let names = [];
  try {
    names = (await fsp.readdir(s.dir)).filter((f) => f.endsWith('.json') && f !== ORDER_FILE);
  } catch (e) { /* noch nichts gespeichert */ }
  if (!names.length) return;
  await fsp.mkdir(target, { recursive: true });
  for (const f of names) await fsp.copyFile(path.join(s.dir, f), path.join(target, f));
  try {
    const old = (await fsp.readdir(s.backups)).filter((f) => /^\d{4}-\d\d-\d\d$/.test(f)).sort().reverse().slice(KEEP_DAYS);
    for (const f of old) await fsp.rm(path.join(s.backups, f), { recursive: true, force: true });
  } catch (e) { /* Aufräumen klappt beim nächsten Mal */ }
}

/* ---------- Anmeldung über die Schulapp-Zentrale ---------- */

// Einmal-Schlüssel: base64url(JSON) "." base64url(HMAC-SHA256(Geheimnis, base64url(JSON))).
// Er gilt eine Minute und nur einmal (Zufallsnummer „n“).
const usedNonces = new Map(); // n → Ablauf (Sekunden)

function checkKey(key) {
  if (!ZENTRALE || typeof key !== 'string' || key.length > 64 * 1024) return null;
  const parts = key.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const want = crypto.createHmac('sha256', Z_SECRET).update(parts[0]).digest();
  const got = Buffer.from(parts[1], 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  let p;
  try { p = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); } catch (e) { return null; }
  const now = Math.floor(Date.now() / 1000);
  if (!p || p.v !== 1 || p.app !== 'zeitstrahl-werkstatt' || typeof p.exp !== 'number' || p.exp < now || p.exp > now + 300) return null;
  for (const [n, exp] of usedNonces) if (exp < now) usedNonces.delete(n);
  if (typeof p.n !== 'string' || !p.n || usedNonces.has(p.n)) return null;
  usedNonces.set(p.n, p.exp);
  return p;
}

// [{id, name}] aus dem Schlüssel, nur mit Kennungen, die auch als Ordnername taugen
const cleanList = (list, max) => (Array.isArray(list) ? list : [])
  .filter((x) => x && typeof x.id === 'string' && SAFE_ID.test(x.id) && typeof x.name === 'string')
  .slice(0, max).map((x) => ({ id: x.id, name: str(x.name, 60) || x.id }));

function setCookie(res, name, token, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Set-Cookie': `${name}=${token}; Path=/; HttpOnly; SameSite=Strict`,
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function zentraleLogin(req, res) {
  if (tooManyWrongLogins(req, false)) return sendJson(res, 429, { fehler: 'Zu viele Versuche. Bitte eine Minute warten.' });
  const d = await readJson(req, 64 * 1024);
  const p = checkKey(d && d.key);
  const bad = () => {
    tooManyWrongLogins(req);
    sendJson(res, 410, { fehler: 'Der Anmelde-Link ist abgelaufen. Bitte die Werkstatt noch einmal aus der Schulapp-Zentrale öffnen.' });
  };
  if (!p) return bad();
  const klassenListe = cleanList(p.klassen, 500);
  for (const k of klassenListe) klasseCtx(k.id, k.name);
  dropExpiredSessions();
  const token = crypto.randomBytes(32).toString('hex');
  if (p.rolle === 'admin' || p.rolle === 'lehrkraft') {
    if (typeof p.id !== 'string' || !SAFE_ID.test(p.id)) return bad();
    if (p.rolle === 'admin') takeOverLegacy(p.id);
    const z = { id: p.id, name: str(p.name, 80), rolle: p.rolle, klassen: klassenListe };
    sessions.set(token, { since: Date.now(), z });
    console.log(`${time()}  Angemeldet über die Zentrale: ${z.name || z.id} (${p.rolle === 'admin' ? 'Admin' : 'Lehrkraft'})`);
    return setCookie(res, COOKIE, token, 200, { weiter: '/lehrkraft' });
  }
  if ((p.rolle === 'kind' || p.rolle === 'klasse') && klassenListe.length) {
    const klasse = klassenListe[0];
    let kind = null;
    let kinder = [];
    if (p.rolle === 'kind') {
      if (typeof p.id !== 'string' || !SAFE_ID.test(p.id)) return bad();
      kinder = cleanList(p.kinder, 200);
      kind = { id: p.id, name: str(p.name, 60) || p.id };
      if (!kinder.some((c) => c.id === kind.id)) kinder.push(kind);
    }
    studentSessions.set(token, { since: Date.now(), rolle: p.rolle, klasse, kind, kinder });
    return setCookie(res, STUDENT_COOKIE, token, 200, { weiter: '/beitrag.html' });
  }
  return bad();
}

// „Alle abmelden“ in der Zentrale: die Schüler-Geräte der Klassen melden sich neu an
async function zentraleLogout(req, res) {
  const d = await readJson(req, 64 * 1024);
  const p = checkKey(d && d.key);
  if (!p || p.rolle !== 'abmelden') return sendJson(res, 403, { fehler: 'Ungültiger Schlüssel.' });
  const ids = new Set(cleanList(p.klassen, 500).map((k) => k.id));
  let n = 0;
  for (const [token, s] of studentSessions) {
    if (ids.has(s.klasse.id)) { studentSessions.delete(token); n++; }
  }
  sendJson(res, 200, { ok: true, abgemeldet: n });
}

/* ---------- Sichern, Löschen und Einspielen einer Klasse durch die Zentrale ---------- */

// Der Inhalt einer Klasse für die Zentrale: { "relativer/pfad": base64 }. Ohne Tageskopien:
// Die liegen ohnehin nicht im Ordner der Klasse.
const MAX_KLASSE = 400 * 1024 * 1024;
async function klasseDateien(k) {
  const out = {};
  let size = 0;
  async function walk(dir, rel) {
    let entries = [];
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      if (e.name.endsWith('.tmp')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), r);
      else if (e.isFile()) {
        const b = await fsp.readFile(path.join(dir, e.name));
        size += b.length;
        if (size > MAX_KLASSE) throw Object.assign(new Error('Die Klasse ist zu groß zum Sichern.'), { status: 413 });
        out[r] = b.toString('base64');
      }
    }
  }
  await walk(k.dir, '');
  return out;
}

// Was in einer Klasse steckt, für den Lösch-Dialog der Zentrale
function klasseBeschreibung(k) {
  const n = k.index.size;
  return n === 1 ? '1 Zeitstrahl der Gruppen' : `${n} Zeitstrahlen der Gruppen`;
}

const SAFE_REL = /^[A-Za-z0-9._ äöüÄÖÜß()+-]{1,120}(\/[A-Za-z0-9._ äöüÄÖÜß()+-]{1,120}){0,3}$/;

async function zentraleKlasse(req, res) {
  const d = await readJson(req, Math.ceil(MAX_KLASSE * 1.4) + 64 * 1024);
  const p = checkKey(d && d.key);
  const liste = cleanList(p && p.klassen, 2);
  if (!p || liste.length !== 1 || !String(p.rolle).startsWith('klasse-')) return sendJson(res, 403, { fehler: 'Ungültiger Schlüssel.' });
  const { id, name } = liste[0];
  return oneAfterAnother(`klasse:${id}`, async () => {
    const k = klasseCtx(id, '');
    if (p.rolle === 'klasse-sichern') {
      const vorhanden = fs.existsSync(k.dir);
      const dateien = vorhanden ? await klasseDateien(k) : {};
      return sendJson(res, 200, { ok: true, dateien, beschreibung: vorhanden ? klasseBeschreibung(k) : '' });
    }
    if (p.rolle === 'klasse-loeschen') {
      const beschreibung = fs.existsSync(k.dir) ? klasseBeschreibung(k) : '';
      await klasseWeg(k);
      console.log(`${time()}  Klasse gelöscht (Zentrale): ${k.name || id}`);
      return sendJson(res, 200, { ok: true, beschreibung });
    }
    if (p.rolle === 'klasse-einspielen') {
      const inhalt = typeof d.inhalt === 'string' ? d.inhalt : '';
      const summe = crypto.createHash('sha256').update(inhalt).digest('hex');
      if (typeof p.hash !== 'string' || p.hash.length !== 64 || !crypto.timingSafeEqual(Buffer.from(p.hash), Buffer.from(summe))) {
        return sendJson(res, 403, { fehler: 'Ungültiger Schlüssel.' });
      }
      let dateien;
      try { dateien = JSON.parse(Buffer.from(inhalt, 'base64').toString('utf8')); } catch (e) { dateien = null; }
      if (!dateien || typeof dateien !== 'object' || Array.isArray(dateien)
        || Object.keys(dateien).some((r) => !SAFE_REL.test(r) || r.split('/').some((t) => t === '.' || t === '..') || typeof dateien[r] !== 'string')) {
        return sendJson(res, 400, { fehler: 'Die gesicherten Daten der Klasse sind beschädigt.' });
      }
      const neu = `${k.dir}.neu-${Date.now().toString(36)}`;
      try {
        for (const [r, b64] of Object.entries(dateien)) {
          const ziel = path.join(neu, ...r.split('/'));
          await fsp.mkdir(path.dirname(ziel), { recursive: true });
          await fsp.writeFile(ziel, Buffer.from(b64, 'base64'));
        }
        await klasseWeg(k);
        await fsp.mkdir(KLASSEN_DIR, { recursive: true });
        await fsp.rename(neu, k.dir).catch(async (e) => { if (Object.keys(dateien).length) throw e; });
      } catch (e) {
        await fsp.rm(neu, { recursive: true, force: true }).catch(() => {});
        throw e;
      }
      klasseCtx(id, name); // neu laden, Name aus der Zentrale
      console.log(`${time()}  Klasse eingespielt (Zentrale): ${name || id}`);
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 403, { fehler: 'Ungültiger Schlüssel.' });
  });
}

// Eine Klasse ganz entfernen: Ordner, Übersicht im Speicher und die angemeldeten Kinder
async function klasseWeg(k) {
  if (!k.id) return;
  klassen.delete(k.id);
  for (const [token, s] of studentSessions) if (s.klasse.id === k.id) studentSessions.delete(token);
  await fsp.rm(k.dir, { recursive: true, force: true });
}

// Ein Konto wurde in der Zentrale gelöscht: Seine eigenen Zeitstrahlen gehen an „an“
// (den Admin, wie seine Klassen). Was dort schon gleich heißt, bekommt einen Zusatz.
async function zentraleKonto(req, res) {
  const d = await readJson(req, 64 * 1024);
  const p = checkKey(d && d.key);
  if (!p || p.rolle !== 'konto-uebergeben' || !SAFE_ID.test(String(p.id)) || !SAFE_ID.test(String(p.an)) || p.id === p.an) {
    return sendJson(res, 403, { fehler: 'Ungültiger Schlüssel.' });
  }
  const alt = storeCtx(p.id);
  const ziel = storeCtx(p.an);
  const n = await oneAfterAnother(`konto:${p.id}`, () => oneAfterAnother(`konto:${p.an}`, async () => {
    let names = [];
    try { names = (await fsp.readdir(alt.dir)).filter((f) => f.endsWith('.json') && f !== ORDER_FILE); } catch (e) { /* keine */ }
    await fsp.mkdir(ziel.dir, { recursive: true });
    for (const f of names) {
      let t = f;
      for (let i = 2; fs.existsSync(path.join(ziel.dir, t)); i++) t = f.replace(/\.json$/, `-${i}.json`);
      await fsp.rename(path.join(alt.dir, f), path.join(ziel.dir, t));
    }
    stores.delete(p.id);
    stores.delete(p.an);
    await fsp.rm(path.join(KONTEN_DIR, p.id), { recursive: true, force: true });
    // Freigaben der Klassen zeigen jetzt auf das neue Konto
    let ids = [];
    try { ids = (await fsp.readdir(KLASSEN_DIR)).filter((x) => SAFE_ID.test(x)); } catch (e) { /* keine */ }
    for (const id of ids) {
      const k = klasseCtx(id);
      const t = await readTask(k);
      if (t.freigabeVon === p.id) {
        const roh = JSON.parse(await fsp.readFile(k.task, 'utf8'));
        roh.freigabeVon = p.an;
        await writeAtomic(k.task, JSON.stringify(roh));
      }
    }
    return names.length;
  }));
  console.log(`${time()}  Konto aufgelöst (Zentrale): ${n} Zeitstrahl(en) übernommen`);
  sendJson(res, 200, { ok: true, uebernommen: n });
}

// Die Klasse eines Schüler-Geräts. Ohne Zentrale die eine Klasse in daten/.
// Mit Zentrale nur nach der Anmeldung über die Zentrale, sonst null.
function studentKlasse(req) {
  if (!ZENTRALE) return { k: LEGACY, s: null };
  const s = studentSession(req);
  return s ? { k: klasseCtx(s.klasse.id, s.klasse.name), s } : null;
}

// Wer wofür: die Klassen einer Lehrkraft (Notzugang: alle bekannten), dazu die gewählte
// (Kopf „X-Klasse“). Leer = bisherige Daten in daten/, nur für Admins.
const teacherKlassen = (who) => (!ZENTRALE ? [] : who.klassen || diskKlassen());

function teacherKlasse(req, who) {
  if (!ZENTRALE) return LEGACY;
  const want = String(req.headers['x-klasse'] || '');
  if (!want) return who.admin ? LEGACY : null;
  const k = teacherKlassen(who).find((x) => x.id === want);
  return k ? klasseCtx(k.id, k.name) : null;
}

/* ---------- Anfragen verteilen ---------- */

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const m = req.method;

  let mm;

  // Für alle Geräte (Schülerseite)
  if (p === '/api/status' && m === 'GET') return sendJson(res, 200, { app: 'zeitstrahl-werkstatt', ok: true });
  // Für die Zentrale: Nimmt diese Werkstatt Einmal-Schlüssel an, und hat sie ihr Geheimnis?
  if (p === '/api/info' && m === 'GET') {
    // „anmeldung“: wohin die Zentrale Lehrkräfte und Kinder schickt. Die Namensliste braucht die Gruppenwahl.
    return sendJson(res, 200, { app: 'zeitstrahl-werkstatt', zentrale: 1, zentraleAktiv: ZENTRALE,
      anmeldung: { lehrkraft: '/zentrale.html', schueler: '/zentrale.html', namensliste: true } });
  }
  if (p === '/api/zentrale/anmelden' && m === 'POST') return zentraleLogin(req, res);
  if (p === '/api/zentrale/abmelden' && m === 'POST') return zentraleLogout(req, res);
  if (p === '/api/zentrale/klasse' && m === 'POST') return zentraleKlasse(req, res);
  if (p === '/api/zentrale/konto' && m === 'POST') return zentraleKonto(req, res);
  // Wer ist dieses Schüler-Gerät?
  if (p === '/api/ich' && m === 'GET') {
    const s = studentSession(req);
    return sendJson(res, 200, {
      zentrale: ZENTRALE, angemeldet: !!s,
      ...(s ? { rolle: s.rolle, klasse: s.klasse, kind: s.kind, kinder: s.kind ? s.kinder : [] } : {}),
    });
  }
  // Was die Schülerseite fragt. Fragt die Lehrkraft-Ansicht dasselbe, gilt ihre gewählte Klasse (unten).
  const schueler = !teacherApi(req) && ((m === 'GET' && (p === '/api/aufgabe' || p === '/api/freigabe'
    || p.startsWith('/api/abgaben/code/') || p === '/api/eigene' || p.startsWith('/api/eigene/')))
    || (m === 'POST' && p === '/api/abgaben'));
  if (schueler) {
    const st = studentKlasse(req);
    if (!st) return sendJson(res, 401, { anmelden: true, fehler: 'Bitte die Werkstatt über die Startseite der Schulapp-Zentrale öffnen.' });
    const { k, s } = st;
    if (p === '/api/aufgabe' && m === 'GET') return sendJson(res, 200, publicTask(await readTask(k)));
    if (p === '/api/freigabe' && m === 'GET') return sendFreigabe(res, k, url.searchParams.get('hash') || '');
    if (p === '/api/abgaben' && m === 'POST') return saveAbgabe(req, res, k, s);
    if ((mm = p.match(/^\/api\/abgaben\/code\/([A-Za-z0-9]{1,10})$/)) && m === 'GET') return loadByCode(req, res, k, mm[1]);
    if ((mm = p.match(/^\/api\/abgaben\/code\/([A-Za-z0-9]{1,10})\/stand$/)) && m === 'GET') {
      const hit = findByCode(req, res, k, mm[1]);
      return hit ? sendStand(res, k, hit) : undefined;
    }
    // Angemeldetes Kind: die Zeitstrahlen der eigenen Gruppen, ohne Code
    if (p.startsWith('/api/eigene') && m === 'GET') {
      if (!s || !s.kind) return sendJson(res, 403, { fehler: 'Nur mit Anmeldung über die Zentrale.' });
      if (p === '/api/eigene') return listOwn(res, k, s);
      if ((mm = p.match(/^\/api\/eigene\/([a-f0-9]{16})(\/stand)?$/))) {
        const hit = findOwn(res, k, s, mm[1]);
        if (!hit) return undefined;
        return mm[2] ? sendStand(res, k, hit) : sendAbgabe(res, k, hit.id);
      }
    }
    return sendJson(res, 404, { fehler: 'Unbekannte Anfrage.' });
  }

  // Anmelden an einem anderen Gerät (Lehrer-PC)
  // Mit Schrägstrich am Ende würden Stil, Skripte und Anfragen unter /lehrkraft/… gesucht
  if (p === '/lehrkraft/') {
    res.writeHead(301, { Location: '/lehrkraft' + url.search });
    return res.end();
  }
  if (p === '/lehrkraft') {
    if (m === 'POST') return login(req, res);
    if (m !== 'GET' && m !== 'HEAD') return send(res, 405, 'Nicht erlaubt');
    if (hasSession(req)) return sendFile(res, path.join(ROOT, 'index.html'));
    if (isLocal(req)) {
      res.writeHead(302, { Location: '/' }); // am Laptop selbst braucht es kein Passwort
      return res.end();
    }
    return loginPage(res, url.searchParams.get('hinweis'));
  }

  // Stand des Passworts, nur am Laptop selbst
  if (p === '/api/zugang' && m === 'GET') {
    if (!localApi(req)) return sendJson(res, 403, { fehler: 'Nur am Laptop der Lehrkraft erlaubt.' });
    return sendJson(res, 200, { ...accessInfo(), port: server.address().port, adressen: lanAddresses() });
  }

  // Nur für die Lehrkraft: am Laptop oder angemeldet an einem anderen Gerät
  if (p.startsWith('/api/')) {
    if (!teacherApi(req)) return sendJson(res, 403, { fehler: 'Nur am Laptop der Lehrkraft erlaubt.' });
    const who = whoTeaches(req);
    const store = storeCtx(who.konto);
    if (p === '/api/abmelden' && m === 'POST') return logout(req, res);
    if (p === '/api/verbindung' && m === 'GET') {
      return sendJson(res, 200, {
        port: server.address().port, adressen: lanAddresses(),
        zentrale: ZENTRALE ? { konto: who.konto, name: who.name, admin: who.admin, klassen: teacherKlassen(who) } : null,
      });
    }
    if (p === '/api/sicherung' && m === 'GET') return loadBackup(res, store);
    if (p === '/api/sicherung' && m === 'PUT') return saveBackup(req, res, store);
    // Alles Weitere gehört zur gewählten Klasse
    const k = teacherKlasse(req, who);
    if (!k) {
      if (p === '/api/aufgabe' && m === 'GET') {
        return sendJson(res, 200, { thema: '', auftrag: '', kategorien: [], gesperrt: false, freigabe: '', freigabeEigen: true, keineKlasse: true });
      }
      if (p === '/api/abgaben' && m === 'GET') return sendJson(res, 200, { abgaben: [], stand: store.stand, keineKlasse: true });
      return sendJson(res, 409, { keineKlasse: true, fehler: 'Bitte oben zuerst eine Klasse wählen.' });
    }
    if (p === '/api/aufgabe' && m === 'GET') return sendJson(res, 200, teacherTask(await readTask(k), store));
    if (p === '/api/aufgabe' && m === 'PUT') return saveTask(req, res, k, store);
    if (p === '/api/abgaben' && m === 'GET') {
      const list = [...k.index.values()].sort((a, b) => a.thema.localeCompare(b.thema, 'de') || a.erstellt.localeCompare(b.erstellt));
      return sendJson(res, 200, { abgaben: list, stand: store.stand });
    }
    if ((mm = p.match(/^\/api\/abgaben\/([a-f0-9]{16})$/))) {
      if (m === 'GET') return sendAbgabe(res, k, mm[1]);
      if (m === 'DELETE') return archiveAbgabe(res, k, mm[1]);
    }
    if ((mm = p.match(/^\/api\/abgaben\/([a-f0-9]{16})\/rueckmeldung$/)) && m === 'PUT') return saveRueckmeldung(req, res, k, mm[1]);
    return sendJson(res, 404, { fehler: 'Unbekannte Anfrage.' });
  }

  if (m !== 'GET' && m !== 'HEAD') return send(res, 405, 'Nicht erlaubt');
  if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
  return serveStatic(req, res, p);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (!res.headersSent) sendJson(res, err.status || 500, { fehler: err.status ? err.message : 'Interner Fehler.' });
    if (!err.status) console.error(err);
  });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\nPort ${PORT} ist schon belegt. Läuft der Server vielleicht schon in einem anderen Fenster?`);
    console.error(`Dann einfach dort weiterarbeiten: http://${withPort('localhost')}`);
    console.error('Belegt ein anderes Programm den Port, in einstellungen.txt einen anderen eintragen, z. B.:  port = 8090\n');
  } else if (err.code === 'EACCES') {
    console.error(`\nPort ${PORT} darf auf diesem Laptop nur mit Administratorrechten genutzt werden.`);
    console.error('Bitte in einstellungen.txt einen Port ab 1024 eintragen, z. B.:  port = 8080\n');
  } else {
    console.error(err);
  }
  process.exit(1);
});

/* ---------- Passwort im Server-Fenster festlegen ---------- */

// Liest eine Eingabe, ohne sie anzuzeigen
function askHidden(question) {
  return new Promise((resolve) => {
    const input = process.stdin;
    process.stdout.write(question);
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    let text = '';
    const done = (value) => {
      input.setRawMode(false);
      input.pause();
      input.removeListener('data', onData);
      process.stdout.write('\n');
      resolve(value);
    };
    const onData = (chunk) => {
      for (const c of chunk) {
        if (c === '\r' || c === '\n') return done(text);
        if (c === '\u0003') { process.stdout.write('\n'); process.exit(1); } // Strg+C
        if (c === '\u007f' || c === '\b') text = [...text].slice(0, -1).join('');
        else if (c >= ' ') text += c;
      }
    };
    input.on('data', onData);
  });
}

async function askPassword(firstStart) {
  console.log('');
  if (firstStart) {
    console.log('  Mit einem Passwort lässt sich die Lehrkraft-Ansicht auch an einem anderen Gerät');
    console.log('  im Netz öffnen, z. B. am Lehrer-PC am Beamer. Die Eingabe bleibt unsichtbar.');
    console.log('  Das Passwort geht unverschlüsselt durchs Schulnetz. Deshalb bitte eines wählen,');
    console.log('  das sonst nirgends benutzt wird.');
    console.log('  Ohne Passwort einfach Enter drücken: Dann geht die Lehrkraft-Ansicht nur an diesem Laptop.');
    console.log('  Später festlegen oder ändern: node server.js --passwort\n');
  } else {
    console.log('  Neues Passwort für die Lehrkraft-Ansicht an anderen Geräten. Die Eingabe bleibt unsichtbar.');
    console.log('  Das Passwort geht unverschlüsselt durchs Schulnetz. Deshalb bitte eines wählen,');
    console.log('  das sonst nirgends benutzt wird.');
    console.log('  Nur Enter: kein Passwort, die Lehrkraft-Ansicht geht dann nur an diesem Laptop.\n');
  }
  for (;;) {
    const pw = await askHidden('  Passwort: ');
    let value;
    if (!pw) {
      value = 'aus';
      console.log('  Kein Passwort. Die Lehrkraft-Ansicht geht nur an diesem Laptop.');
    } else if ([...pw].length < MIN_PASSWORD) {
      console.log(`  Das Passwort braucht mindestens ${MIN_PASSWORD} Zeichen.\n`);
      continue;
    } else if ((await askHidden('  Noch einmal: ')) !== pw) {
      console.log('  Die beiden Eingaben stimmen nicht überein.\n');
      continue;
    } else {
      const salt = crypto.randomBytes(16).toString('hex');
      value = `scrypt:${salt}:${hashPassword(pw, salt)}`;
    }
    if (await saveSetting('passwort', value)) {
      if (value !== 'aus') console.log('  Passwort gespeichert (nur als Hash in einstellungen.txt).');
    }
    return;
  }
}

// Speichert eine Einstellung, beim ersten Fehlschlag nach einer kurzen Pause noch einmal.
// Klappt es gar nicht, startet der Server trotzdem und sagt, was man selbst eintragen kann.
async function saveSetting(key, value) {
  for (let attempt = 1; ; attempt++) {
    try {
      writeSetting(key, value);
      return true;
    } catch (e) {
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      console.error(`\n  einstellungen.txt ließ sich nicht schreiben (${e.code || e.message}).`);
      if (WINDOWS_HINT) console.error(WINDOWS_HINT);
      console.error('  Bitte die Datei im Ordner der Werkstatt mit einem Editor öffnen und am Ende diese Zeile eintragen:\n');
      console.error(`  ${key} = ${value}\n`);
      console.error('  Danach das Server-Fenster schließen und neu starten. Bis dahin geht die Lehrkraft-Ansicht nur an diesem Laptop.\n');
      return false;
    }
  }
}

// Beim ersten Start oder mit --passwort fragen. Ohne Konsole (z. B. als Dienst) geht das nicht.
async function ensurePassword() {
  const firstStart = !passwordDecided();
  if (!ASK_PASSWORD && !firstStart) return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    if (ASK_PASSWORD) {
      console.error('\nDas Passwort lässt sich nur in einem Terminal festlegen: node server.js --passwort\n');
      process.exit(1);
    }
    console.log('\n  Kein Passwort für andere Geräte festgelegt. Dafür einmal im Terminal starten: node server.js --passwort');
    return;
  }
  await askPassword(firstStart);
}

async function main() {
  await ensurePassword();
  for (const dir of [DATA, ABGABEN, TIMELINES]) removeTmp(dir);
  loadIndex(LEGACY);
  loadTimelines(LEGACY_STORE);
  listen();
}

const listen = () => server.listen(PORT, '0.0.0.0', () => {
  const local = `http://${withPort('localhost')}`;
  const lan = lanAddresses();
  console.log('\n  Zeitstrahl-Werkstatt läuft.\n');
  console.log(`  Lehrkraft (dieser Laptop):  ${local}`);
  if (lan.length) {
    console.log(`  iPads der Klasse:           http://${withPort(lan[0])}`);
    for (const ip of lan.slice(1)) console.log(`                              http://${withPort(ip)}`);
  } else {
    console.log('  Keine Netzwerkverbindung gefunden. Ist der Laptop im WLAN?');
  }
  if (lan.length && readAccess()) {
    console.log(`  Lehrer-PC (mit Passwort):   http://${withPort(lan[0])}/lehrkraft`);
  } else if (lan.length) {
    console.log('  Lehrer-PC:                  nur mit Passwort, festlegen mit: node server.js --passwort');
  }
  console.log(`\n  Port ${PORT} (änderbar in einstellungen.txt)`);
  console.log('  Zum Beenden dieses Fenster schließen oder Strg+C drücken.\n');
  if (OPEN_BROWSER) {
    const cmd = process.platform === 'win32' ? `start "" "${local}"` : process.platform === 'darwin' ? `open "${local}"` : `xdg-open "${local}"`;
    exec(cmd, () => {});
  }
});

main();
