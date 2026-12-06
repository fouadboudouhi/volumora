// Keeps the snapshots of several Volumora installations, one account each. No database, no dependencies: every
// account is a folder. Registration needs an invitation code from whoever runs the server, so a public address does
// not fill the disk. Older versions of each account stay, so a mistake can be undone.
// The server can also hold one Claude key for everyone: the app then talks to Claude through here, and each account
// gets a monthly budget in dollars that the admin sets.
import {
  createCipheriv,
  createECDH,
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  scrypt,
  sign,
  timingSafeEqual,
} from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const KEEP_LATEST = 20;
const KEEP_DAILY_DAYS = 60;
// Wrong passwords and invitations from one address, whatever the name.
const MAX_FAILURES = 10;
const FAILURE_WINDOW = 10 * 60 * 1000;
// Wrong passwords for one account from one address.
const MAX_PAIR_FAILURES = 10;
// Wrong passwords for one account, from anywhere: enough for typos, too few to guess. An address the account was
// signed in from lately is not held back by this, so strangers cannot lock its owner out.
const MAX_ACCOUNT_FAILURES = 20;
const ACCOUNT_WINDOW = 60 * 60 * 1000;
const DAY = 86400000;
// A sign-in that was not used for this long ends by itself; the 21st one pushes out the one unused the longest.
const SESSION_IDLE = 90 * DAY;
const MAX_SESSIONS = 20;
// How long an address counts as one the account was signed in from, and how many are kept.
const ADDRESS_DAYS = 30;
const MAX_ADDRESSES = 20;
const USERNAME = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const MIN_PASSWORD = 8;
const VERSION = /^\d{13}-[0-9a-f]{8}$/;
const ANTHROPIC = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2026-10-21';
// A whole week of recipes takes a while, and the answer streams all the way.
const AI_TIMEOUT = 360000;
// Dollars per million tokens and per search, the same table as in the app. A cache entry kept for an hour costs
// twice the input price to write, the usual five minutes a quarter more.
const PRICE = { input: 4, output: 20, cacheWrite: 5, cacheWriteHour: 8, cacheRead: 0.2, search: 0.01 };
// Claude is paid with the owner's key, so the server decides what may be asked for, not the apps: only models this
// table has a price for, answers no longer than the longest an app needs (Prepora's plan), and of Claude's paid
// extras only the two the apps use.
const MODELS = { 'claude-opus-5-5': PRICE };
const MAX_OUTPUT_TOKENS = 32000;
const AI_BETAS = ['server-side-fallback-2026-07-01', 'server-side-fallback-2026-06-01'];
const SERVER_TOOL = /^web_(search|fetch)_\d{8}$/;
const MAX_TOOL_USES = 5;
// A page Claude fetches is read as input and paid for; this is plenty for a recipe.
const MAX_FETCH_TOKENS = 60000;
const REFUSED_FIELDS = ['mcp_servers', 'container', 'speed', 'service_tier', 'inference_geo'];
// For guessing what a request may cost before it runs: a picture, and what one web search brings back.
const IMAGE_TOKENS = 5000;
const SEARCH_TOKENS = 10000;
// Requests of one account that may be on their way to Claude at the same time.
const MAX_AI_PARALLEL = 4;
// Sign-in, push and admin calls are a few hundred bytes. Only snapshots and Claude requests carry weight, and those
// are read only once it is known who sends them. A Claude request holds a conversation and at most a few pictures.
const SMALL_BODY = 16 * 1024;
const ALARM_BODY = 256 * 1024;
const AI_BODY = 8 * 1024 * 1024;
// How much a stranger may still send once the answer is out (it is dropped) before the connection is cut.
const UNREAD_BYTES = 1024 * 1024;
const DEFAULT_BUDGET = 5;
// Other apps of the same person get their own place, so they can never overwrite each other's data. Only the apps
// that exist get one: a made-up name must not open a new place on the disk.
const APP_NAME = /^[a-z][a-z0-9-]{1,30}$/;
const SNAPSHOT_APPS = new Set(['prepora']);
const MAX_SUBSCRIPTIONS = 10;
const MAX_ALARMS = 200;
const MAX_ALARM_DAYS = 60;
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const isPushService = (url) => url.protocol === 'https:' && PUSH_HOSTS.test(url.hostname);
// Each app's alarms only go to that app's own subscriptions. Untagged ones belong together, as before apps said who
// they are, so an app that sends no name keeps working unchanged.
const appOf = (value) => (value === undefined ? '' : APP_NAME.test(value) ? value : null);
const sameApp = (a, b) => (a.app || '') === (b.app || '');
const base64url = (data) => Buffer.from(data).toString('base64url');
export const costOf = (usage = {}, price = PRICE) => {
  const written = usage.cache_creation_input_tokens || 0;
  const forAnHour = Math.min(written, usage.cache_creation?.ephemeral_1h_input_tokens || 0);
  return (
    ((usage.input_tokens || 0) * price.input +
      (usage.output_tokens || 0) * price.output +
      (written - forAnHour) * price.cacheWrite +
      forAnHour * price.cacheWriteHour +
      (usage.cache_read_input_tokens || 0) * price.cacheRead) /
      1e6 +
    (usage.server_tool_use?.web_search_requests || 0) * price.search
  );
};

// Roughly how many tokens something holds: text by its length, a picture at a flat figure whatever its bytes.
function tokensIn(value) {
  if (typeof value === 'string') return value.length / 3;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + tokensIn(item), 0);
  if (!value || typeof value !== 'object') return 1;
  if (value.type === 'image' && value.source?.type === 'base64') return IMAGE_TOKENS;
  return Object.values(value).reduce((sum, item) => sum + tokensIn(item), 0);
}

// The request as it goes on to Claude with a guess at what it may cost, or what is wrong with it. The guess is the
// longest answer allowed plus everything Claude has to read: the request itself and what its web tools may bring.
export function aiRequest(asked) {
  if (!asked || typeof asked !== 'object' || Array.isArray(asked)) return { error: 'request' };
  const price = typeof asked.model === 'string' && Object.hasOwn(MODELS, asked.model) ? MODELS[asked.model] : null;
  if (!price) return { error: 'model' };
  const length = Number(asked.max_tokens);
  if (!Number.isInteger(length) || length < 1) return { error: 'request' };
  if (REFUSED_FIELDS.some((field) => field in asked)) return { error: 'request' };
  if (asked.tools !== undefined && !Array.isArray(asked.tools)) return { error: 'request' };
  const tools = [];
  let fromTheWeb = 0;
  let searches = 0;
  for (const tool of asked.tools || []) {
    if (!tool || typeof tool !== 'object') return { error: 'request' };
    // The apps' own tools run on the phone and cost nothing extra; Claude's own tools are billed per use.
    if (tool.type === undefined || tool.type === 'custom') tools.push(tool);
    else if (typeof tool.type !== 'string' || !SERVER_TOOL.test(tool.type)) return { error: 'tool' };
    else {
      const given = Number(tool.max_uses);
      const uses = given >= 1 ? Math.min(Math.floor(given), MAX_TOOL_USES) : MAX_TOOL_USES;
      if (tool.type.startsWith('web_fetch')) {
        const page = Number(tool.max_content_tokens);
        const size = page >= 1 ? Math.min(Math.floor(page), MAX_FETCH_TOKENS) : MAX_FETCH_TOKENS;
        tools.push({ ...tool, max_uses: uses, max_content_tokens: size });
        fromTheWeb += uses * size;
      } else {
        tools.push({ ...tool, max_uses: uses });
        fromTheWeb += uses * SEARCH_TOKENS;
        searches += uses;
      }
    }
  }
  const request = { ...asked, max_tokens: Math.min(length, MAX_OUTPUT_TOKENS), ...(asked.tools ? { tools } : {}) };
  const inputTokens = Math.ceil(tokensIn([request.system, request.tools, request.messages]));
  const dollars =
    ((inputTokens + fromTheWeb) * price.input + request.max_tokens * price.output) / 1e6 + searches * price.search;
  return { price, request, estimate: { inputTokens, dollars } };
}

// Reads what an answer costs while it passes through; null when it said nothing about that at all. An answer that
// breaks off never says how long it got, so its length is then estimated from the text that came (hidden thinking
// is not in it, so this is the lower end).
function usageMeter(streamed) {
  let rest = '';
  let usage = null;
  let written = 0;
  let ended = false;
  const read = (line) => {
    if (!line.startsWith('data:')) return;
    try {
      const event = JSON.parse(line.slice(5));
      if (event.type === 'message_start') usage = { ...event.message?.usage };
      else if (event.type === 'message_delta') {
        usage = { ...usage, ...event.usage };
        ended = true;
      } else if (event.type === 'content_block_delta') {
        const { text, thinking, partial_json: input } = event.delta || {};
        written += String(text ?? thinking ?? input ?? '').length;
      }
    } catch {
      // A broken line carries no usage.
    }
  };
  return {
    feed(text) {
      rest += text;
      if (!streamed) return;
      const lines = rest.split(/\r?\n/);
      rest = lines.pop();
      lines.forEach(read);
    },
    usage() {
      if (!streamed) {
        try {
          return JSON.parse(rest).usage || null;
        } catch {
          return null;
        }
      }
      read(rest);
      if (ended || !usage) return usage;
      return { ...usage, output_tokens: Math.max(usage.output_tokens || 0, Math.ceil(written / 3)) };
    },
  };
}
const monthKey = (at) => new Date(at).toISOString().slice(0, 7);
const asBudget = (value) => {
  const n = Number(value);
  return value !== null && value !== '' && Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
};

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
// scrypt runs beside the server, not in its way: one check takes a while, and nobody else should wait for it.
const scryptAsync = promisify(scrypt);
const hashPassword = async (password, salt = randomBytes(16).toString('hex')) =>
  `${salt}:${(await scryptAsync(String(password), salt, 64)).toString('hex')}`;
// A name that does not exist is checked against this, so the answer takes as long as for one that does and does
// not tell which names are taken.
const NO_ACCOUNT = `${'0'.repeat(32)}:${'0'.repeat(128)}`;
export const passwordMatches = async (password, stored) => {
  const [salt, hash] = String(stored || NO_ACCOUNT).split(':');
  const valid = !!salt && /^[0-9a-f]{128}$/.test(hash || '');
  const computed = await scryptAsync(String(password), valid ? salt : NO_ACCOUNT.split(':')[0], 64);
  return valid && stored !== NO_ACCOUNT && timingSafeEqual(Buffer.from(hash, 'hex'), computed);
};
// A file that is missing is empty; one that cannot be read is an error. Taking a broken account file for a missing
// one would let a stranger register the name and read its data, and a broken list of invitations or Claude
// settings would be overwritten with an empty one.
const unreadable = (file, cause) =>
  Object.assign(new Error(`cannot read ${file}`), { code: 'EUNREADABLE', cause });
const readJson = async (file, fallback) => {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw unreadable(file, err);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw unreadable(file, err);
  }
};
// Written whole, forced onto the disk and renamed into place, so neither a crash nor a power cut leaves a half or
// empty file behind.
async function writeDurable(file, data) {
  const temporary = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const handle = await open(temporary, 'w', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (err) {
    await rm(temporary, { force: true });
    throw err;
  }
  // The new name is only safe on the disk once the folder is written too.
  const folder = await open(dirname(file), 'r').catch(() => null);
  if (!folder) return;
  try {
    await folder.sync();
  } catch {
    // Some systems cannot sync a folder; the file itself is on the disk.
  } finally {
    await folder.close().catch(() => {});
  }
}
const writeJson = (file, value) => writeDurable(file, JSON.stringify(value, null, 2));

// The address that limits count against. An IPv6 address counts by its /64: one connection hands out a whole /64,
// and a phone changes its address within it all the time.
export function addressOf(raw) {
  const ip = String(raw).replace(/%.*$/, '').replace(/^::ffff:(?=\d+\.)/i, '');
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups
    .slice(0, 4)
    .map((group) => (parseInt(group, 16) || 0).toString(16))
    .join(':')}::/64`;
}

// A push subscription the server can encrypt for: a point on the P-256 curve and a 16-byte secret. One that is not
// would make every message to it fail.
export function validPushKeys(keys) {
  try {
    const browser = Buffer.from(String(keys?.p256dh ?? ''), 'base64url');
    const secret = Buffer.from(String(keys?.auth ?? ''), 'base64url');
    if (browser.length !== 65 || browser[0] !== 4 || secret.length !== 16) return false;
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    ecdh.computeSecret(browser);
    return true;
  } catch {
    return false;
  }
}

// What the admin script and the server share: accounts and invitations on disk.
export function store(dataDir) {
  const usersDir = join(dataDir, 'users');
  const invitesFile = join(dataDir, 'invites.json');
  const aiFile = join(dataDir, 'ai.json');
  const accountFile = (name) => join(usersDir, name, 'account.json');
  const account = (name) => readJson(accountFile(name), null);
  const saveAccount = async (name, data) => {
    await mkdir(join(usersDir, name, 'snapshots'), { recursive: true });
    await writeJson(accountFile(name), data);
  };
  // One change at a time per file: read, change and write back as a whole. Without this, two requests that end in
  // the same moment overwrite each other, and a counted cost, a new sign-in or a used invitation is gone again.
  const queues = new Map();
  const exclusive = (key, work) => {
    const run = (queues.get(key) || Promise.resolve()).then(() => work());
    const tail = run.catch(() => {});
    queues.set(key, tail);
    tail.then(() => queues.get(key) === tail && queues.delete(key));
    return run;
  };
  // The name of no account, so the list of invitations has a queue of its own.
  const INVITES = '/invites';
  const update = (name, change) =>
    exclusive(name, async () => {
      const data = await account(name);
      if (!data) return null;
      const next = change(data);
      await saveAccount(name, next);
      return next;
    });
  const invites = () => readJson(invitesFile, []);
  const saveInvites = async (list) => {
    await mkdir(dataDir, { recursive: true });
    await writeJson(invitesFile, list);
  };
  const pushFile = (name) => join(usersDir, name, 'push.json');
  const pushOf = async (name) => ({ subscriptions: [], alarms: [], ...(await readJson(pushFile(name), {})) });
  return {
    dataDir,
    usersDir,
    account,
    saveAccount,
    exclusive,
    update,
    snapshotsDir: (name) => join(usersDir, name, 'snapshots'),
    appDir: (name, app) => join(usersDir, name, 'apps', app),
    pushOf,
    // Like `update`, for the reminders and devices of an account. `change` returns what to write, or nothing to
    // leave the file as it is.
    updatePush: (name, change) =>
      exclusive(`/push/${name}`, async () => {
        const push = await pushOf(name);
        const next = change(push);
        if (!next) return push;
        await mkdir(join(usersDir, name), { recursive: true });
        await writeJson(pushFile(name), next);
        return next;
      }),
    // The server's own key pair for Web Push, made once. Push services only need the public half.
    async pushKeys() {
      const file = join(dataDir, 'push.json');
      const found = await readJson(file, null);
      if (found) return found;
      const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const jwk = privateKey.export({ format: 'jwk' });
      const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
      const keys = { privateJwk: jwk, publicKey: base64url(raw) };
      await mkdir(dataDir, { recursive: true });
      await writeJson(file, keys);
      return keys;
    },
    users: async () => (await readdir(usersDir).catch(() => [])).filter((name) => USERNAME.test(name)).sort(),
    invites,
    // The Claude key and the budget a new account starts with. The key is never handed out again.
    ai: () => readJson(aiFile, {}),
    saveAi: async (data) => {
      await mkdir(dataDir, { recursive: true });
      await writeJson(aiFile, data);
    },
    budgetOf: (data, ai) => asBudget(data?.budget) ?? asBudget(ai?.defaultBudget) ?? DEFAULT_BUDGET,
    usedThisMonth: (data, at = Date.now()) => Number(data?.usage?.[monthKey(at)]) || 0,
    addUsage: (name, dollars, at = Date.now()) =>
      update(name, (data) => {
        const month = monthKey(at);
        return { ...data, usage: { ...(data.usage || {}), [month]: (Number(data.usage?.[month]) || 0) + dollars } };
      }),
    setAdmin: async (name, admin) => !!(await update(name, (data) => ({ ...data, admin: !!admin }))),
    setBudget: async (name, budget) =>
      !!(await update(name, ({ budget: old, ...rest }) => {
        const value = asBudget(budget);
        return value === null ? rest : { ...rest, budget: value };
      })),
    saveInvites,
    createInvite: () =>
      exclusive(INVITES, async () => {
        const code = randomBytes(6).toString('hex').match(/.{4}/g).join('-');
        await saveInvites([...(await invites()), { code, createdAt: new Date().toISOString() }]);
        return code;
      }),
    register(name, password, invite) {
      if (!USERNAME.test(name)) return { error: 'username' };
      if (String(password).length < MIN_PASSWORD) return { error: 'password' };
      // One registration at a time, and the invitation is marked as used before the account exists: otherwise
      // several people signing up in the same moment would all get in on one code.
      return exclusive(INVITES, async () => {
        const list = await invites();
        const found = list.find((i) => i.code === String(invite).trim().toLowerCase() && !i.usedBy);
        if (!found) return { error: 'invite' };
        // A folder without a readable account is still someone's: their data must not go to a newcomer.
        const exists = await stat(join(usersDir, name)).then(
          () => true,
          () => false
        );
        if (exists || (await account(name))) return { error: 'taken' };
        const hashed = await hashPassword(password);
        found.usedBy = name;
        found.usedAt = new Date().toISOString();
        await saveInvites(list);
        await saveAccount(name, { password: hashed, createdAt: found.usedAt, sessions: [] });
        return { ok: true };
      });
    },
    // Every device has to sign in again with the new password, except the one given by `keep` (a session hash).
    setPassword: async (name, password, keep = null) => {
      const hash = await hashPassword(password);
      return !!(await update(name, (data) => ({
        ...data,
        password: hash,
        sessions: (data.sessions || []).filter((s) => keep && s.hash === keep),
        generation: (data.generation || 0) + 1,
      })));
    },
  };
}

// Web Push: the message is encrypted for that one browser (RFC 8291), the server signs who it is (RFC 8292).
export function encryptPush(subscription, text) {
  const browser = Buffer.from(subscription.keys.p256dh, 'base64url');
  const secret = Buffer.from(subscription.keys.auth, 'base64url');
  const ecdh = createECDH('prime256v1');
  const own = ecdh.generateKeys();
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), browser, own]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(browser), secret, info, 32));
  const salt = randomBytes(16);
  const key = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  const body = Buffer.concat([cipher.update(Buffer.from(text)), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(4096);
  return Buffer.concat([salt, size, Buffer.from([own.length]), own, body]);
}
function vapidHeader(keys, endpoint, at) {
  const part = (value) => base64url(JSON.stringify(value));
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({
    aud: new URL(endpoint).origin,
    exp: Math.floor(at / 1000) + 12 * 3600,
    sub: 'https://fouad-boudouhi.de/prepora/',
  })}`;
  const key = createPrivateKey({ key: keys.privateJwk, format: 'jwk' });
  const signature = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${base64url(signature)}, k=${keys.publicKey}`;
}

export function createSyncServer({
  dataDir,
  origins,
  maxBytes = 64 * 1024 * 1024,
  now = Date.now,
  anthropicUrl = ANTHROPIC,
  pushAllowed = isPushService,
}) {
  const db = store(dataDir);

  // A key is only kept once Claude accepted it, checked with the free token count.
  async function checkKey(key) {
    try {
      const response = await fetch(`${anthropicUrl}/v1/messages/count_tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION },
        body: JSON.stringify({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'Hi' }] }),
        signal: AbortSignal.timeout(20000),
      });
      return response.ok ? null : response.status === 401 ? 'key' : 'anthropic';
    } catch {
      return 'anthropic';
    }
  }

  const aiState = async (data) => {
    const ai = await db.ai();
    return {
      available: !!ai.key,
      budget: db.budgetOf(data, ai),
      used: Math.round(db.usedThisMonth(data, now()) * 10000) / 10000,
      month: monthKey(now()),
    };
  };
  // Wrong passwords and invitations per address, per account and address, and per account.
  const failures = new Map();
  const pairFailures = new Map();
  const accountFailures = new Map();
  // Names without an account are counted the same way, so the answers do not tell which names exist, but only in
  // memory: made-up names must not fill the disk.
  const ghostFailures = new Map();
  // Wrong passwords per account are also kept on disk: a restart must not hand out a fresh set of guesses.
  // Addresses stay in memory only. A list that cannot be read is started anew rather than stopping every sign-in.
  const failuresFile = join(dataDir, 'failures.json');
  const ready = readJson(failuresFile, {})
    .then((saved) => {
      for (const [name, entry] of Object.entries(saved && typeof saved === 'object' ? saved : {}))
        if (USERNAME.test(name) && Number.isFinite(entry?.count) && Number.isFinite(entry?.at))
          accountFailures.set(name, { count: entry.count, at: entry.at });
    })
    .catch((err) => console.error(err));
  // Each write holds the whole current state, so while one is running, the next only has to happen once more.
  let writing = null;
  let again = false;
  const rememberFailures = () => {
    if (writing) {
      again = true;
      return writing;
    }
    writing = (async () => {
      do {
        again = false;
        await writeJson(failuresFile, Object.fromEntries(accountFailures));
      } while (again);
    })()
      .catch((err) => console.error(err))
      .finally(() => {
        writing = null;
      });
    return writing;
  };
  // What each account has on its way to Claude right now: how many requests, and what they may cost at most.
  const aiRunning = new Map();
  // Counts in a window; the map forgets old entries so it cannot grow without end.
  const count = (map, key, window, limit) => {
    const entry = map.get(key);
    if (entry && now() - entry.at > window) map.delete(key);
    if (map.size > 10000) for (const [k, v] of map) if (now() - v.at > window) map.delete(k);
    // Still too many: the oldest go, so a flood of addresses or names cannot use up the memory.
    for (const k of map.keys()) {
      if (map.size <= 10000) break;
      map.delete(k);
    }
    return (map.get(key)?.count || 0) >= limit;
  };
  const note = (map, key) => {
    const entry = map.get(key);
    map.set(key, { count: (entry?.count || 0) + 1, at: entry?.at ?? now() });
  };
  const unnote = (map, key) => {
    const entry = map.get(key);
    if (entry?.count > 1) map.set(key, { ...entry, count: entry.count - 1 });
    else map.delete(key);
  };

  const versions = async (name, dir = db.snapshotsDir(name)) =>
    (await readdir(dir).catch(() => []))
      .filter((file) => file.endsWith('.json'))
      .map((file) => file.slice(0, -5))
      .filter((version) => VERSION.test(version))
      .sort();

  // Newest ones, plus the last one of each recent day. With only the known apps having a place, that bounds what one
  // account can store.
  async function prune(name, dir = db.snapshotsDir(name)) {
    const all = await versions(name, dir);
    const keep = new Set(all.slice(-KEEP_LATEST));
    const days = new Map();
    all.forEach((version) => {
      const at = Number(version.split('-')[0]);
      if (now() - at <= KEEP_DAILY_DAYS * DAY) days.set(new Date(at).toISOString().slice(0, 10), version);
    });
    days.forEach((version) => keep.add(version));
    await Promise.all(
      all.filter((v) => !keep.has(v)).map((v) => rm(join(dir, `${v}.json`), { force: true }))
    );
  }

  // A body over its limit is never kept in memory. A small one is refused as soon as that is clear. A large upload
  // from someone signed in (`patient`) is read on to its end and thrown away, up to twice the limit, so the app gets
  // a proper answer instead of a broken connection.
  const readBody = (req, limit = maxBytes, patient = false) =>
    new Promise((resolve, reject) => {
      const tooLarge = () => reject(Object.assign(new Error('too large'), { status: 413 }));
      if (!patient && Number(req.headers['content-length']) > limit) return tooLarge();
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size <= limit) {
          chunks.push(chunk);
          return;
        }
        chunks.length = 0;
        if (!patient || size > limit * 2) {
          req.removeAllListeners('data');
          tooLarge();
        }
      });
      req.on('end', () => (size > limit ? tooLarge() : resolve(Buffer.concat(chunks))));
      req.on('error', reject);
    });

  // A sign-in counts from its last use; one from before that was noted counts from when it was made.
  const lastUse = (entry) => Date.parse(entry.used ?? entry.at) || 0;
  const live = (entry) => now() - lastUse(entry) <= SESSION_IDLE;
  // The addresses an account was signed in from lately, kept as a short hash. Strangers cannot lock its owner out
  // from these (see MAX_ACCOUNT_FAILURES).
  const addressKey = (ip) => sha256(`address:${ip}`).slice(0, 16);
  const knows = (data, ip) => now() - (Number(data?.addresses?.[addressKey(ip)]) || 0) <= ADDRESS_DAYS * DAY;
  const withAddress = (addresses, ip) =>
    Object.fromEntries(
      Object.entries({ ...(addresses || {}), [addressKey(ip)]: now() })
        .filter(([, at]) => now() - Number(at) <= ADDRESS_DAYS * DAY)
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_ADDRESSES)
    );

  // `name.secret`: the name may hold dots itself, the secret never does, so the last dot is the one that divides.
  const session = async (token) => {
    const cut = token ? token.lastIndexOf('.') : -1;
    if (cut < 1) return null;
    const name = token.slice(0, cut);
    if (!USERNAME.test(name)) return null;
    const data = await db.account(name);
    const hash = sha256(token.slice(cut + 1));
    const entry = data?.sessions?.find((s) => s.hash === hash);
    return entry && live(entry) ? { name, data, hash, entry } : null;
  };
  // Notes when a sign-in was used and from where, at most once a day for each, so not every request writes.
  const touch = async ({ name, data, hash, entry }, ip) => {
    const stale = now() - lastUse(entry) > DAY;
    const fresh = now() - (Number(data.addresses?.[addressKey(ip)]) || 0) <= DAY;
    if (!stale && fresh) return;
    await db.update(name, (current) => ({
      ...current,
      sessions: (current.sessions || []).map((s) => (s.hash === hash ? { ...s, used: new Date(now()).toISOString() } : s)),
      addresses: withAddress(current.addresses, ip),
    }));
  };
  // Sign-ins no longer used go first; a 21st pushes out the one unused the longest, never the one in daily use.
  // `checked` is the account as it was when the password was checked: a new password or "sign out everywhere" that
  // came in while the check ran must not be undone by it. Returns null then.
  const openSession = async (name, ip, checked = null) => {
    const secret = randomBytes(32).toString('hex');
    const at = new Date(now()).toISOString();
    const entry = { hash: sha256(secret), at, used: at };
    let stale = false;
    await db.update(name, (data) => {
      stale = !!checked && (data.password !== checked.password || (data.generation || 0) !== (checked.generation || 0));
      if (stale) return data;
      return {
        ...data,
        sessions: [...(data.sessions || []).filter(live), entry]
          .sort((a, b) => lastUse(a) - lastUse(b))
          .slice(-MAX_SESSIONS),
        addresses: withAddress(data.addresses, ip),
      };
    });
    return stale ? null : `${name}.${secret}`;
  };

  // Hands out every alarm that is due. One account or one device that fails stops nobody else.
  async function sendDueAlarms() {
    const keys = await db.pushKeys();
    for (const name of await db.users()) {
      try {
        await sendDueFor(name, keys);
      } catch (err) {
        console.error(err);
      }
    }
  }
  async function sendDueFor(name, keys) {
    // Taken off the list and written down before anything goes out, so a failure can lose a reminder but never
    // repeat it.
    let due = [];
    const push = await db.updatePush(name, (current) => {
      due = current.alarms.filter((alarm) => alarm.at <= now());
      return due.length ? { ...current, alarms: current.alarms.filter((alarm) => alarm.at > now()) } : null;
    });
    if (!due.length) return;
    const account = await db.account(name);
    const signedIn = new Set((account?.sessions || []).filter(live).map((s) => s.hash));
    // By address and sign-in: the same browser subscribed anew while messages went out must not go with the old.
    const which = (s) => `${s.endpoint} ${s.session || ''}`;
    const gone = new Set();
    for (const alarm of due) {
      for (const subscription of push.subscriptions.filter((s) => sameApp(s, alarm))) {
        if (gone.has(which(subscription))) continue;
        // A device whose sign-in ended gets nothing more of this account.
        if (subscription.session && !signedIn.has(subscription.session)) {
          gone.add(which(subscription));
          continue;
        }
        let request;
        try {
          request = {
            method: 'POST',
            headers: {
              authorization: vapidHeader(keys, subscription.endpoint, now()),
              'content-encoding': 'aes128gcm',
              'content-type': 'application/octet-stream',
              ttl: String(alarm.ttl ?? 3600),
              urgency: 'high',
            },
            body: encryptPush(subscription, JSON.stringify({ title: alarm.title, body: alarm.body, id: alarm.id })),
            signal: AbortSignal.timeout(15000),
          };
        } catch {
          // Keys nothing can be encrypted for (stored before they were checked): this device can never be reached.
          gone.add(which(subscription));
          continue;
        }
        const response = await fetch(subscription.endpoint, request).catch(() => null);
        if (response?.status === 404 || response?.status === 410) gone.add(which(subscription));
      }
    }
    if (gone.size) await dropSubscriptions(name, (s) => gone.has(which(s)));
  }
  const dropSubscriptions = (name, matches) =>
    db.updatePush(name, (current) =>
      current.subscriptions.some(matches)
        ? { ...current, subscriptions: current.subscriptions.filter((s) => !matches(s)) }
        : null
    );

  // One guess at a password or an invitation, from an address and for a name (none for a registration). It is
  // counted before the slow check runs, so guesses sent all at once cannot pass the limits while the first ones are
  // still being checked. A name that does not exist is counted like one that does, so the answers do not tell which
  // names are taken. Returns null when a limit holds it back, otherwise a function that takes this one guess back
  // once it turned out right.
  const attempt = (ip, name, data) => {
    const pair = name && `${name} ${ip}`;
    const perName = data ? accountFailures : ghostFailures;
    if (count(failures, ip, FAILURE_WINDOW, MAX_FAILURES)) return null;
    if (name && count(pairFailures, pair, ACCOUNT_WINDOW, MAX_PAIR_FAILURES)) return null;
    if (name && !knows(data, ip) && count(perName, name, ACCOUNT_WINDOW, MAX_ACCOUNT_FAILURES)) return null;
    note(failures, ip);
    if (name) {
      note(pairFailures, pair);
      note(perName, name);
      if (data) rememberFailures();
    }
    return () => {
      unnote(failures, ip);
      if (!name) return;
      unnote(pairFailures, pair);
      unnote(perName, name);
      if (data) rememberFailures();
    };
  };

  const server = createServer(async (req, res) => {
    const origin = req.headers.origin;
    const cors = origins.includes(origin)
      ? {
          'access-control-allow-origin': origin,
          'access-control-allow-headers': 'authorization, content-type, if-match, anthropic-version, anthropic-beta',
          'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
          'access-control-expose-headers': 'etag',
          'access-control-max-age': '600',
          vary: 'origin',
        }
      : {};
    // How much of an upload is still let through (and dropped) once the answer is out. Little for a stranger, a
    // whole backup for someone signed in, whose app should get its answer rather than a broken connection.
    let unreadLimit = UNREAD_BYTES;
    let dropping = false;
    const send = (status, body = null, headers = {}) => {
      res.writeHead(status, { ...cors, 'cache-control': 'no-store', ...headers });
      res.end(body);
      if (req.complete || dropping) return;
      dropping = true;
      let unread = 0;
      req.on('error', () => {});
      req.on('data', (chunk) => {
        unread += chunk.length;
        if (unread > unreadLimit) req.destroy();
      });
    };
    const json = (status, value, headers) =>
      send(status, JSON.stringify(value), { 'content-type': 'application/json', ...headers });
    try {
      if (req.method === 'OPTIONS') return send(204);
      const { pathname } = new URL(req.url, 'http://local');
      if (pathname === '/v1/health') return json(200, { ok: true });

      // The proxy in front (Tailscale Funnel) adds the real address last; anything before it the client could
      // have written itself.
      const forwarded = String(req.headers['x-forwarded-for'] || '')
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .pop();
      // Only a plain address counts; anything else (a port, brackets) is not what the proxy writes.
      const ip = addressOf(
        forwarded && isIP(forwarded.replace(/%.*$/, '')) ? forwarded : String(req.socket.remoteAddress)
      );
      const tooMany = () => json(429, { error: 'too many attempts' });
      const bodyJson = async (limit = SMALL_BODY) => {
        const value = JSON.parse((await readBody(req, Math.min(limit, maxBytes))).toString('utf8') || '{}');
        return value && typeof value === 'object' ? value : {};
      };
      await ready;

      // Only guessing is held back: wrong passwords and invitations (see `attempt`). A request with a sign-in that
      // has ended is no guess (a sign-in cannot be guessed), so it never locks out others behind the same address.
      // A success takes back only its own count: whoever has an account of their own must not buy fresh guesses.
      if (req.method === 'POST' && pathname === '/v1/register') {
        if (count(failures, ip, FAILURE_WINDOW, MAX_FAILURES)) return tooMany();
        const { username, password, invite } = await bodyJson();
        const guess = attempt(ip, null, null);
        if (!guess) return tooMany();
        const name = String(username ?? '').trim().toLowerCase();
        const result = await db.register(name, String(password ?? ''), invite ?? '');
        if (result.error) return json(result.error === 'invite' ? 403 : 400, { error: result.error });
        guess();
        return json(200, { token: await openSession(name, ip) });
      }
      if (req.method === 'POST' && pathname === '/v1/login') {
        if (count(failures, ip, FAILURE_WINDOW, MAX_FAILURES)) return tooMany();
        const { username, password } = await bodyJson();
        const name = String(username ?? '').trim().toLowerCase();
        const valid = USERNAME.test(name);
        const data = valid ? await db.account(name) : null;
        const guess = attempt(ip, valid ? name : null, data);
        if (!guess) return tooMany();
        // Checked for a name that does not exist as well, so the answer's timing does not tell.
        const right = await passwordMatches(String(password ?? ''), data?.password);
        if (!data || !right) return json(401, { error: 'user' });
        guess();
        pairFailures.delete(`${name} ${ip}`);
        const token = await openSession(name, ip, data);
        return token ? json(200, { token }) : json(401, { error: 'user' });
      }

      const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const who = await session(token);
      if (!who) return json(401, { error: 'session' });
      await touch(who, ip).catch((err) => console.error(err));
      unreadLimit = maxBytes;
      const { name } = who;
      if (req.method === 'GET' && pathname === '/v1/me')
        return json(200, { username: name, admin: !!who.data.admin, ai: await aiState(who.data) });
      if (req.method === 'POST' && pathname === '/v1/ai/messages') {
        const ai = await db.ai();
        if (!ai.key) return json(503, { error: 'no ai' });
        // A place is taken before anything of the request is read, so one account cannot make the server hold many
        // large requests at once. `reserved` is what this request may cost, once that is known.
        const places = aiRunning.get(name) || { count: 0, dollars: 0 };
        if (places.count >= MAX_AI_PARALLEL) return json(429, { error: 'busy' });
        aiRunning.set(name, { count: places.count + 1, dollars: places.dollars });
        let reserved = 0;
        try {
          const asked = JSON.parse((await readBody(req, AI_BODY, true)).toString('utf8'));
          const { price, request, estimate, error } = aiRequest(asked);
          if (error) return json(400, { error });
          // Looked at one request at a time, with the account read fresh. The budget has to cover what this request
          // may cost, and what is still on its way to Claude counts as spent already: otherwise many requests sent
          // in the same moment would all pass on the same old figure.
          const refused = await db.exclusive(name, async () => {
            const data = (await db.account(name)) || who.data;
            const budget = db.budgetOf(data, ai);
            const used = db.usedThisMonth(data, now());
            const running = aiRunning.get(name);
            if (used >= budget || used + estimate.dollars > budget) return [402, { error: 'budget', used, budget }];
            if (used + running.dollars + estimate.dollars > budget) return [429, { error: 'busy' }];
            reserved = estimate.dollars;
            aiRunning.set(name, { count: running.count, dollars: running.dollars + reserved });
            return null;
          });
          if (refused) return json(...refused);
          // The caller going away ends the request at Claude as well, so nobody pays for an answer no one reads.
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), AI_TIMEOUT);
          res.on('close', () => {
            if (!res.writableFinished) controller.abort();
          });
          const version = String(req.headers['anthropic-version'] || '');
          const betas = String(req.headers['anthropic-beta'] || '')
            .split(',')
            .map((beta) => beta.trim())
            .filter((beta) => AI_BETAS.includes(beta));
          let upstream;
          try {
            upstream = await fetch(`${anthropicUrl}/v1/messages`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-api-key': ai.key,
                'anthropic-version': /^\d{4}-\d{2}-\d{2}$/.test(version) ? version : ANTHROPIC_VERSION,
                ...(betas.length ? { 'anthropic-beta': betas.join(',') } : {}),
              },
              body: JSON.stringify(request),
              signal: controller.signal,
            });
          } catch {
            clearTimeout(timer);
            return json(502, { error: 'anthropic' });
          }
          const kind = upstream.headers.get('content-type') || 'application/json';
          res.writeHead(upstream.status, { ...cors, 'cache-control': 'no-store', 'content-type': kind });
          // Streamed through unchanged; the usage figures in the events say what this answer cost.
          const decoder = new TextDecoder();
          const meter = usageMeter(kind.includes('text/event-stream'));
          try {
            for await (const chunk of upstream.body) {
              if (!res.destroyed) res.write(chunk);
              meter.feed(decoder.decode(chunk, { stream: true }));
            }
          } catch {
            // The client or Claude went away; what came through was still paid for.
          } finally {
            clearTimeout(timer);
          }
          // Counted before the answer ends, so whoever asks for the budget right after sees this answer in it. An
          // answer that broke off before it said anything about its cost was still read by Claude: that much is
          // counted. A cost that cannot be written down must not take the answer, or the server, with it.
          try {
            const usage = meter.usage() || { input_tokens: estimate.inputTokens };
            if (upstream.ok) await db.addUsage(name, costOf(usage, price), now());
          } catch (err) {
            console.error(err);
          }
          res.end();
          return;
        } finally {
          const running = aiRunning.get(name);
          if (!running || running.count <= 1) aiRunning.delete(name);
          else aiRunning.set(name, { count: running.count - 1, dollars: Math.max(0, running.dollars - reserved) });
        }
      }

      if (pathname.startsWith('/v1/admin/')) {
        if (!who.data.admin) return json(403, { error: 'admin' });
        if (req.method === 'GET' && pathname === '/v1/admin/overview') {
          const ai = await db.ai();
          const users = [];
          for (const user of await db.users()) {
            const data = await db.account(user);
            users.push({
              username: user,
              admin: !!data?.admin,
              createdAt: data?.createdAt || '',
              budget: db.budgetOf(data, ai),
              ownBudget: asBudget(data?.budget),
              used: Math.round(db.usedThisMonth(data, now()) * 10000) / 10000,
            });
          }
          const invites = (await db.invites())
            .filter((i) => !i.usedBy)
            .map(({ code, createdAt }) => ({ code, createdAt }));
          return json(200, {
            ai: { configured: !!ai.key, defaultBudget: asBudget(ai.defaultBudget) ?? DEFAULT_BUDGET },
            month: monthKey(now()),
            users,
            invites,
          });
        }
        if (req.method === 'PUT' && pathname === '/v1/admin/ai') {
          const { key, defaultBudget } = await bodyJson();
          const ai = await db.ai();
          if (key !== undefined) {
            const value = String(key).trim();
            if (value) {
              const problem = await checkKey(value);
              if (problem) return json(400, { error: problem });
              ai.key = value;
            } else delete ai.key;
          }
          if (defaultBudget !== undefined) {
            const value = asBudget(defaultBudget);
            if (value === null) return json(400, { error: 'budget' });
            ai.defaultBudget = value;
          }
          await db.saveAi(ai);
          return json(200, { configured: !!ai.key, defaultBudget: asBudget(ai.defaultBudget) ?? DEFAULT_BUDGET });
        }
        if (req.method === 'POST' && pathname === '/v1/admin/invites')
          return json(200, { code: await db.createInvite() });
        const user = pathname.match(/^\/v1\/admin\/users\/([a-z0-9._-]+)$/);
        if (user && req.method === 'PUT') {
          if (!USERNAME.test(user[1])) return json(404, { error: 'not found' });
          const { budget } = await bodyJson();
          if (budget !== null && asBudget(budget) === null) return json(400, { error: 'budget' });
          if (!(await db.setBudget(user[1], budget))) return json(404, { error: 'not found' });
          return json(200, { ok: true });
        }
        return json(404, { error: 'not found' });
      }
      // Signing out ends this device's sign-in, and its reminders for this account with it.
      if (req.method === 'POST' && pathname === '/v1/logout') {
        await db.update(name, (data) => ({
          ...data,
          sessions: (data.sessions || []).filter((s) => s.hash !== who.hash),
        }));
        await dropSubscriptions(name, (s) => s.session === who.hash);
        return json(200, { ok: true });
      }
      // For a lost phone: every device of the account is signed out and gets no more reminders.
      if (req.method === 'POST' && pathname === '/v1/logout-all') {
        await db.update(name, (data) => ({ ...data, sessions: [], generation: (data.generation || 0) + 1 }));
        await dropSubscriptions(name, () => true);
        return json(200, { ok: true });
      }
      // A password of one's own, for instance after the admin set a new one. The current one has to be given, and
      // guessing it is held back like a sign-in. Every other device is signed out.
      if (req.method === 'POST' && pathname === '/v1/password') {
        const { password, newPassword } = await bodyJson();
        const data = await db.account(name);
        const guess = attempt(ip, name, data);
        if (!guess) return tooMany();
        if (!(await passwordMatches(String(password ?? ''), data?.password))) return json(401, { error: 'user' });
        guess();
        if (String(newPassword ?? '').length < MIN_PASSWORD) return json(400, { error: 'password' });
        await db.setPassword(name, String(newPassword), who.hash);
        await dropSubscriptions(name, (s) => s.session && s.session !== who.hash);
        return json(200, { ok: true });
      }

      if (req.method === 'GET' && pathname === '/v1/push/key')
        return json(200, { key: (await db.pushKeys()).publicKey });
      if (req.method === 'POST' && pathname === '/v1/push/subscribe') {
        const request = await bodyJson();
        const { endpoint, keys } = request.subscription ?? {};
        const app = appOf(request.app);
        let url = null;
        try {
          url = new URL(endpoint);
        } catch {
          // Stays null and is refused below.
        }
        if (!url || !pushAllowed(url) || !validPushKeys(keys) || app === null)
          return json(400, { error: 'subscription' });
        // Bound to this sign-in: when it ends, so do the reminders on this device.
        const entry = {
          endpoint,
          keys: { p256dh: String(keys.p256dh), auth: String(keys.auth) },
          ...(app ? { app } : {}),
          session: who.hash,
        };
        await db.updatePush(name, (push) => ({
          ...push,
          subscriptions: [...push.subscriptions.filter((s) => s.endpoint !== endpoint), entry].slice(
            -MAX_SUBSCRIPTIONS
          ),
        }));
        // The same browser under another account before: it belongs to this one now, and gets nothing of the other.
        for (const other of await db.users())
          if (other !== name)
            await dropSubscriptions(other, (s) => s.endpoint === endpoint).catch((err) => console.error(err));
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && pathname === '/v1/push/unsubscribe') {
        const { endpoint } = await bodyJson();
        await dropSubscriptions(name, (s) => s.endpoint === String(endpoint ?? ''));
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && pathname === '/v1/push/alarms') {
        // `set` adds or replaces by id, `cancel` removes by id, both within the app. The app decides what is due when;
        // `ttl` says how long a late message is still worth delivering, in seconds.
        const request = await bodyJson(ALARM_BODY);
        const { set = [], cancel = [] } = request;
        const app = appOf(request.app);
        if (!Array.isArray(set) || !Array.isArray(cancel) || app === null) return json(400, { error: 'alarms' });
        const clean = set.map(({ id, at, title, body, ttl }) => ({
          id: String(id).slice(0, 100),
          at: Number(at),
          title: String(title ?? '').slice(0, 100),
          body: String(body ?? '').slice(0, 300),
          ...(ttl != null && Number.isFinite(Number(ttl)) ? { ttl: Math.min(86400, Math.max(0, Math.round(ttl))) } : {}),
          ...(app ? { app } : {}),
        }));
        if (clean.some((alarm) => !alarm.id || !Number.isFinite(alarm.at) || alarm.at > now() + MAX_ALARM_DAYS * DAY))
          return json(400, { error: 'alarms' });
        const remove = new Set([...cancel.map(String), ...clean.map((alarm) => alarm.id)]);
        let overLimit = false;
        await db.updatePush(name, (push) => {
          const alarms = [...push.alarms.filter((alarm) => (alarm.app || '') !== app || !remove.has(alarm.id)), ...clean];
          overLimit = alarms.length > MAX_ALARMS;
          return overLimit ? null : { ...push, alarms };
        });
        return overLimit ? json(400, { error: 'alarms' }) : json(200, { ok: true });
      }

      // Without an app name this is the Volumora data, as it always was.
      const place = pathname.match(/^\/v1\/apps\/([^/]+)\/snapshot$/);
      if (place && !SNAPSHOT_APPS.has(place[1])) return json(404, { error: 'not found' });
      const dir = place ? db.appDir(name, place[1]) : db.snapshotsDir(name);
      const all = await versions(name, dir);
      const latest = all.at(-1);
      const file = (version) => join(dir, `${version}.json`);
      if (place && req.method === 'GET') {
        if (!latest) return json(404, { error: 'nothing stored yet' });
        return send(200, await readFile(file(latest)), { 'content-type': 'application/json', etag: `"${latest}"` });
      }
      if (place && req.method === 'PUT') {
        const claimed = (req.headers['if-match'] || '').replaceAll('"', '');
        if (latest && claimed !== latest) return json(412, { error: 'newer data', latest }, { etag: `"${latest}"` });
        const body = await readBody(req, maxBytes, true);
        JSON.parse(body.toString('utf8'));
        const version = `${String(now()).padStart(13, '0')}-${sha256(body).slice(0, 8)}`;
        await mkdir(dir, { recursive: true });
        await writeDurable(file(version), body);
        await prune(name, dir);
        return json(200, { version }, { etag: `"${version}"` });
      }
      if (pathname === '/v1/snapshot' && req.method === 'GET') {
        if (!latest) return json(404, { error: 'nothing stored yet' });
        return send(200, await readFile(file(latest)), { 'content-type': 'application/json', etag: `"${latest}"` });
      }
      if (pathname === '/v1/snapshot' && req.method === 'PUT') {
        const claimed = (req.headers['if-match'] || '').replaceAll('"', '');
        if (latest && claimed !== latest) return json(412, { error: 'newer data', latest }, { etag: `"${latest}"` });
        const body = await readBody(req, maxBytes, true);
        JSON.parse(body.toString('utf8'));
        const version = `${String(now()).padStart(13, '0')}-${sha256(body).slice(0, 8)}`;
        await mkdir(dir, { recursive: true });
        await writeDurable(file(version), body);
        await prune(name);
        return json(200, { version }, { etag: `"${version}"` });
      }
      if (pathname === '/v1/snapshots' && req.method === 'GET') {
        const list = await Promise.all(
          all.map(async (version) => ({
            version,
            savedAt: new Date(Number(version.split('-')[0])).toISOString(),
            bytes: (await stat(file(version))).size,
          }))
        );
        return json(200, { snapshots: list.reverse() });
      }
      const old = pathname.match(/^\/v1\/snapshots\/([^/]+)$/);
      if (old && req.method === 'GET' && all.includes(old[1]))
        return send(200, await readFile(file(old[1])), { 'content-type': 'application/json' });
      return json(404, { error: 'not found' });
    } catch (err) {
      // An answer that is already on its way cannot be replaced by an error; trying would bring the server down.
      if (res.headersSent) {
        console.error(err);
        return res.destroy();
      }
      if (err instanceof SyntaxError) return json(400, { error: 'not json' });
      if (err.status === 413) return json(413, { error: 'too large' });
      console.error(err);
      return json(500, { error: 'server error' });
    }
  });
  server.sendDueAlarms = sendDueAlarms;
  return server;
}

if (process.argv[1]?.endsWith('server.js')) {
  const dataDir = process.env.DATA_DIR || '/data';
  await mkdir(dataDir, { recursive: true });
  const origins = (process.env.ALLOWED_ORIGINS || 'https://fouad-boudouhi.de').split(',');
  const server = createSyncServer({ dataDir, origins, anthropicUrl: process.env.ANTHROPIC_URL || ANTHROPIC });
  server.listen(Number(process.env.PORT) || 8787, () => console.log('Volumora sync is listening'));
  let sending = false;
  setInterval(async () => {
    if (sending) return;
    sending = true;
    await server.sendDueAlarms().catch((err) => console.error(err));
    sending = false;
  }, 5000);
}
