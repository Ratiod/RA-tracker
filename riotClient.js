// riotClient.js
// Node port of SCRIM_STATS_LAST2.bat — reads the local Riot lockfile, fetches
// match details + player names, and pushes finished scrims to the tracker API.
//
// Changes in this version:
//  - failed matches are retried with backoff instead of being abandoned
//  - real HTTP status + Riot message shown in errors
//  - request timeouts (a hung request can no longer freeze the watcher)
//  - optional "custom games only" filter
//  - already-uploaded matches are remembered across restarts
//  - safer match-ID extraction + partial-line handling when tailing the log
//  - client version / shard cached instead of re-reading the whole log each time
//  - "retry last failed match" support

const fs = require("fs");
const path = require("path");
const https = require("https");

// Same base64 client-platform header the .bat used.
const CLIENT_PLATFORM_B64 =
  "ew0KCSJwbGF0Zm9ybVR5cGUiOiAiUEMiLA0KCSJwbGF0Zm9ybU9TIjogIldpbmRvd3MiLA0KCSJwbGF0Zm9ybU9TVmVyc2lvbiI6ICIxMC4wLjE5MDQyLjEuMjU2LjY0Yml0IiwNCgkicGxhdGZvcm1DaGlwc2V0IjogIlVua25vd24iDQp9";

const FALLBACK_CLIENT_VERSION = "release-12.06-shipping-19-4440219";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const MATCH_ID_RE = new RegExp(UUID, "g");
// Preferred: the match ID as it appears in a core-game URL. Falls back to any UUID on the line.
const MATCH_URL_RE = new RegExp(`core-game/v1/matches/(${UUID})`, "g");

// How long a match ID has to go "quiet" in the log (no new mentions) before
// we treat the match as finished and try to fetch/upload it.
const QUIET_MS = 45_000;
// How often we poll the log file for new lines / re-check quiet matches.
const POLL_MS = 5_000;
// Matches older than this are dropped from memory so the map doesn't grow forever.
const FORGET_MS = 6 * 60 * 60 * 1000; // 6 hours
// Wait times between retries of a failed match (match-details is often not ready right away).
const RETRY_DELAYS_MS = [20_000, 45_000, 90_000, 180_000, 300_000];
// Never read more than this much new log in one go.
const MAX_READ_BYTES = 64 * 1024 * 1024;
// How long to trust the cached client version / shard.
const META_TTL_MS = 10 * 60 * 1000;

function getLockfilePath() {
  return path.join(process.env.LOCALAPPDATA || "", "Riot Games", "Riot Client", "Config", "lockfile");
}
function getLogPath() {
  return path.join(process.env.LOCALAPPDATA || "", "VALORANT", "Saved", "Logs", "ShooterGame.log");
}

function httpRequest(url, { method = "GET", headers = {}, body = null, insecure = false, timeout = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      return reject(e);
    }
    const options = {
      method,
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      headers,
    };
    if (insecure) options.rejectUnauthorized = false;

    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ statusCode: res.statusCode, body: data }));
      res.on("error", reject);
    });
    req.setTimeout(timeout, () => req.destroy(new Error(`Request timed out after ${Math.round(timeout / 1000)}s`)));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

class RiotClient {
  /**
   * @param {object} opts
   * @param {() => {apiUrl:string, trackerKey:string, riotId:string, customOnly?:boolean}} opts.getConfig
   * @param {(msg:string)=>void} opts.onLog
   * @param {(status:'idle'|'watching'|'error')=>void} opts.onStatus
   * @param {(result:{ok:boolean,message:string})=>void} opts.onUpload
   * @param {(matchId:string)=>boolean} [opts.isUploaded]   persisted "already done" check
   * @param {(matchId:string)=>void} [opts.markUploaded]    persist a finished match ID
   */
  constructor({ getConfig, onLog, onStatus, onUpload, isUploaded, markUploaded }) {
    this.getConfig = getConfig;
    this.onLog = onLog || (() => {});
    this.onStatus = onStatus || (() => {});
    this.onUpload = onUpload || (() => {});
    this.isUploaded = isUploaded || (() => false);
    this.markUploaded = markUploaded || (() => {});

    this.running = false;
    this.paused = false;
    this.timer = null;
    this.logReadPos = 0;
    this.partial = ""; // incomplete last line carried over to the next read
    // matchId -> { lastSeen, uploaded, attempts, nextTryAt }
    this.seenMatches = new Map();
    this.puuid = null;
    this.lastFailedId = null;
    this._loggedWaiting = false;
    this._meta = null; // { version, shard, at }
    this._metaStale = false;
  }

  log(msg) {
    this.onLog(`[${new Date().toLocaleTimeString()}] ${msg}`);
  }

  start() {
    this.paused = false;
    if (this.running) {
      this.onStatus("watching");
      this.log("Resumed \u2014 watching for finished matches\u2026");
      return;
    }
    this.running = true;
    this.onStatus("watching");
    this.log("Watching for finished matches\u2026");
    this._loop();
  }

  /** Stop picking up new matches, but let anything already mid-upload finish. */
  pause() {
    if (!this.running || this.paused) return;
    this.paused = true;
    this.onStatus("paused");
    this.log("Paused \u2014 no new matches will be picked up until resumed.");
  }

  resume() {
    if (!this.running || !this.paused) return;
    this.start();
  }

  /** Halt everything immediately, including the poll loop. */
  stop() {
    this.running = false;
    this.paused = false;
    this.seenMatches.clear();
    this.partial = "";
    if (this.timer) clearTimeout(this.timer);
    this.onStatus("idle");
    this.log("Stopped watching.");
  }

  /** Re-queue the most recent match that failed, so it is retried straight away. */
  retryLast() {
    if (!this.running) {
      this.log("Start watching first, then use Retry.");
      return false;
    }
    let id = this.lastFailedId;
    if (!id) {
      // fall back to the most recently seen match that never finished
      let newest = 0;
      for (const [mid, e] of this.seenMatches) {
        if (!e.uploaded && e.lastSeen >= newest) {
          newest = e.lastSeen;
          id = mid;
        }
      }
    }
    if (!id) {
      this.log("Nothing to retry \u2014 no failed matches.");
      return false;
    }
    const entry = this.seenMatches.get(id) || {};
    entry.uploaded = false;
    entry.attempts = 0;
    entry.nextTryAt = 0;
    entry.lastSeen = 0; // counts as "quiet" immediately
    this.seenMatches.set(id, entry);
    this._metaStale = true;
    this.paused = false;
    this.log(`Retrying match ${id.slice(0, 8)}\u2026`);
    return true;
  }

  async _loop() {
    if (!this.running) return;
    try {
      if (!this.paused) await this._tick();
    } catch (err) {
      this.log(`Watcher error: ${err.message}`);
    }
    if (!this.running) return;
    this.timer = setTimeout(() => this._loop(), POLL_MS);
  }

  _extractMatchIds(line) {
    const specific = [...line.matchAll(MATCH_URL_RE)].map((m) => m[1]);
    if (specific.length) return specific;
    return line.match(MATCH_ID_RE) || [];
  }

  async _tick() {
    const lockfilePath = getLockfilePath();
    if (!fs.existsSync(lockfilePath)) {
      if (!this._loggedWaiting) {
        this.log("Waiting for Valorant to be running\u2026");
        this._loggedWaiting = true;
      }
      return;
    }
    this._loggedWaiting = false;

    const logPath = getLogPath();
    if (!fs.existsSync(logPath)) return;

    const stats = fs.statSync(logPath);
    if (stats.size < this.logReadPos) {
      // log rotated (new Valorant session)
      this.logReadPos = 0;
      this.partial = "";
      this._meta = null;
    }

    if (stats.size > this.logReadPos) {
      let start = this.logReadPos;
      if (stats.size - start > MAX_READ_BYTES) {
        start = stats.size - MAX_READ_BYTES;
        this.partial = "";
      }
      const length = stats.size - start;
      const buffer = Buffer.alloc(length);
      let bytesRead = 0;
      const fd = fs.openSync(logPath, "r");
      try {
        bytesRead = fs.readSync(fd, buffer, 0, length, start);
      } finally {
        fs.closeSync(fd);
      }
      this.logReadPos = start + bytesRead;

      // latin1 so a multi-byte character split across two reads can't corrupt anything;
      // everything we look for (UUIDs, "ares-coregame") is plain ASCII.
      const text = this.partial + buffer.toString("latin1", 0, bytesRead);
      const lines = text.split(/\r?\n/);
      this.partial = lines.pop() || "";
      if (this.partial.length > 20_000) this.partial = "";

      for (const line of lines) {
        if (!line.includes("ares-coregame")) continue;
        for (const id of this._extractMatchIds(line)) {
          if (this.puuid && id === this.puuid) continue;
          if (this.isUploaded(id)) continue;
          const entry = this.seenMatches.get(id) || { lastSeen: 0, uploaded: false, attempts: 0, nextTryAt: 0 };
          entry.lastSeen = Date.now();
          this.seenMatches.set(id, entry);
        }
      }
    }

    await this._checkQuietMatches();
    this._forgetOldMatches();
  }

  async _checkQuietMatches() {
    const now = Date.now();
    for (const [id, entry] of this.seenMatches) {
      if (!this.running) return;
      if (entry.uploaded) continue;
      if (now - entry.lastSeen < QUIET_MS) continue;
      if (entry.nextTryAt && Date.now() < entry.nextTryAt) continue;

      const res = await this._processMatch(id);
      entry.attempts = (entry.attempts || 0) + 1;

      if (res.ok) {
        entry.uploaded = true;
        this.markUploaded(id);
        if (this.lastFailedId === id) this.lastFailedId = null;
      } else if (res.retryable && entry.attempts <= RETRY_DELAYS_MS.length) {
        const delay = RETRY_DELAYS_MS[entry.attempts - 1];
        entry.nextTryAt = Date.now() + delay;
        this.lastFailedId = id;
        this.log(
          `Will retry match ${id.slice(0, 8)}\u2026 in ${Math.round(delay / 1000)}s ` +
            `(attempt ${entry.attempts}/${RETRY_DELAYS_MS.length}).`
        );
      } else {
        // permanent failure — stop trying automatically (the Retry button can still re-queue it)
        entry.uploaded = true;
        this.lastFailedId = id;
        if (res.retryable) this.log(`Giving up on match ${id.slice(0, 8)}\u2026 after ${entry.attempts} tries. Use "Retry last failed match" to try again.`);
        // only pop a notification once we've really given up, not on every retry
        if (res.message) this.onUpload({ ok: false, message: res.message });
      }
    }
  }

  _forgetOldMatches() {
    const now = Date.now();
    for (const [id, entry] of this.seenMatches) {
      if (now - entry.lastSeen > FORGET_MS && now - (entry.nextTryAt || 0) > FORGET_MS) this.seenMatches.delete(id);
    }
  }

  _isCustomGame(matchData) {
    const info = matchData && matchData.matchInfo;
    if (!info) return false; // malformed response: don't treat as custom
    return info.provisioningFlowID === "CustomGame" || !info.queueID;
  }

  /** @returns {Promise<{ok:boolean, retryable?:boolean}>} */
  async _processMatch(matchId) {
    const cfg = this.getConfig();
    const short = `${matchId.slice(0, 8)}\u2026`;
    if (!cfg.trackerKey || !cfg.apiUrl) {
      this.log(`Match ${short} finished, but no tracker key is set yet.`);
      return { ok: false, retryable: false };
    }

    this.log(`Match ${short} finished \u2014 fetching details\u2026`);
    try {
      const auth = await this._getAuth();
      const { version: clientVersion, shard } = this._getLogMeta(this._metaStale);
      this._metaStale = false;

      const matchData = await this._fetchMatchDetails({ ...auth, clientVersion, shard, matchId });

      if (cfg.customOnly !== false && !this._isCustomGame(matchData)) {
        const info = matchData.matchInfo || {};
        this.log(
          `Match ${short} skipped \u2014 not a custom game ` +
            `(${info.queueID || "no queue"} / ${info.provisioningFlowID || "no flow"}).`
        );
        return { ok: true };
      }

      await this._resolveNames({ ...auth, clientVersion, shard, matchData });

      const result = await this._uploadToTracker({
        apiUrl: cfg.apiUrl,
        trackerKey: cfg.trackerKey,
        riotId: cfg.riotId,
        puuid: auth.puuid,
        matchData,
      });

      if (result.ok) {
        this.log(result.message);
        if (!result.duplicate) this.onUpload(result); // no popup for silently-skipped duplicates
        return { ok: true };
      }
      const msg = `Couldn't upload match ${short}: ${result.message}`;
      this.log(msg);
      return { ok: false, retryable: !!result.retryable, message: msg };
    } catch (err) {
      this._metaStale = true; // re-read client version / shard on the next attempt
      const msg = `Couldn't process match ${short}: ${err.message}`;
      this.log(msg);
      return { ok: false, retryable: err.retryable !== false, message: msg };
    }
  }

  async _getAuth() {
    const lockfilePath = getLockfilePath();
    const raw = fs.readFileSync(lockfilePath, "utf8").trim();
    const parts = raw.split(":");
    const port = parts[2];
    const password = parts[3];
    if (!port || !password) throw new Error("Could not read the Riot lockfile.");

    const resp = await httpRequest(`https://127.0.0.1:${port}/entitlements/v1/token`, {
      headers: { Authorization: "Basic " + Buffer.from(`riot:${password}`).toString("base64") },
      insecure: true,
    });
    let json;
    try {
      json = JSON.parse(resp.body);
    } catch {
      throw new Error("Riot client API returned an unexpected response.");
    }
    if (!json.accessToken) throw new Error("Could not get a Riot auth token (is Valorant running and logged in?).");
    this.puuid = json.subject;
    return { accessToken: json.accessToken, entitlementToken: json.token, puuid: json.subject, port, password };
  }

  /** Client version + shard from the Valorant log, cached so we don't re-read a huge file for every match. */
  _getLogMeta(force = false) {
    if (!force && this._meta && Date.now() - this._meta.at < META_TTL_MS) return this._meta;

    const logPath = getLogPath();
    const versionRe = /(release-\d+\.\d+-shipping-\d+-\d+)/;
    const versionRe2 = /(release-[\d.]+-shipping-\d+-\d+)/;
    const shardRe = /pd\.([a-z]+)\.a\.pvp\.net/;

    const find = (text) => {
      const v = text.match(versionRe) || text.match(versionRe2);
      const s = text.match(shardRe);
      return { version: v ? v[1] : null, shard: s ? s[1] : null };
    };

    let found = { version: null, shard: null };
    try {
      // Both values show up early in the log, so look at the first few MB first.
      const fd = fs.openSync(logPath, "r");
      try {
        const size = fs.fstatSync(fd).size;
        const headLen = Math.min(size, 4 * 1024 * 1024);
        const buf = Buffer.alloc(headLen);
        const n = fs.readSync(fd, buf, 0, headLen, 0);
        found = find(buf.toString("latin1", 0, n));
      } finally {
        fs.closeSync(fd);
      }
      if (!found.version || !found.shard) {
        const all = find(fs.readFileSync(logPath, "latin1"));
        found = { version: found.version || all.version, shard: found.shard || all.shard };
      }
    } catch {
      /* fall through to defaults */
    }

    this._meta = {
      version: found.version || FALLBACK_CLIENT_VERSION,
      shard: found.shard || "ap",
      at: Date.now(),
    };
    return this._meta;
  }

  async _fetchMatchDetails({ accessToken, entitlementToken, clientVersion, shard, matchId }) {
    const resp = await httpRequest(`https://pd.${shard}.a.pvp.net/match-details/v1/matches/${matchId}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "X-Riot-Entitlements-JWT": entitlementToken,
        "X-Riot-ClientPlatform": CLIENT_PLATFORM_B64,
        "X-Riot-ClientVersion": clientVersion,
      },
    });
    let json;
    try {
      json = JSON.parse(resp.body);
    } catch {
      const err = new Error(`Match-details API returned an unexpected response (HTTP ${resp.statusCode}).`);
      err.retryable = resp.statusCode === 429 || resp.statusCode >= 500 || resp.statusCode === 404;
      throw err;
    }
    if (json.errorCode || resp.statusCode >= 400) {
      const bits = [`HTTP ${resp.statusCode}`];
      if (json.errorCode) bits.push(json.errorCode);
      if (json.message) bits.push(String(json.message).slice(0, 120));
      const err = new Error(`Riot API error: ${bits.join(" \u2014 ")}`);
      // Not-ready-yet (404), rate limit, server hiccups and expired-token style errors are worth retrying.
      err.retryable =
        resp.statusCode === 404 ||
        resp.statusCode === 429 ||
        resp.statusCode >= 500 ||
        /BAD_CLAIMS|TOKEN|EXPIRED/i.test(String(json.errorCode || ""));
      throw err;
    }
    return json;
  }

  async _resolveNames({ accessToken, entitlementToken, clientVersion, shard, matchData, port, password }) {
    const puuids = (matchData.players || []).map((p) => p.subject);

    let nameList = [];
    try {
      const resp = await httpRequest(`https://pd.${shard}.a.pvp.net/name-service/v2/players`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "X-Riot-Entitlements-JWT": entitlementToken,
          "X-Riot-ClientPlatform": CLIENT_PLATFORM_B64,
          "X-Riot-ClientVersion": clientVersion,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(puuids),
      });
      nameList = JSON.parse(resp.body);
    } catch {
      /* best effort */
    }
    const nameMap = {};
    for (const entry of Array.isArray(nameList) ? nameList : []) {
      if (entry.Subject) nameMap[entry.Subject] = entry;
    }
    for (const player of matchData.players || []) {
      const info = nameMap[player.subject];
      if (info && info.GameName) {
        player.gameName = info.GameName;
        player.tagLine = info.TagLine;
      }
    }

    // Fallback for accounts the name-service can't resolve (e.g. some CN accounts) —
    // same local chat-API trick the .bat used.
    const missing = (matchData.players || []).filter((p) => !p.gameName);
    if (missing.length && port && password) {
      try {
        const chatResp = await httpRequest(`https://127.0.0.1:${port}/chat/v5/participants`, {
          headers: { Authorization: "Basic " + Buffer.from(`riot:${password}`).toString("base64") },
          insecure: true,
        });
        const chatJson = JSON.parse(chatResp.body);
        const chatMap = {};
        for (const p of chatJson.participants || []) {
          if (p.puuid) chatMap[p.puuid] = p;
        }
        for (const player of missing) {
          const cp = chatMap[player.subject];
          if (cp && cp.game_name) {
            player.gameName = cp.game_name;
            player.tagLine = cp.game_tag;
          } else if (cp && cp.name) {
            player.gameName = cp.name;
            player.tagLine = "";
          }
        }
      } catch {
        /* best effort — leave unresolved names as-is */
      }
    }

    for (const player of matchData.players || []) {
      if (!player.gameName) {
        player.gameName = "Unknown";
        player.tagLine = (player.subject || "").slice(0, 8);
      }
    }
  }

  async _uploadToTracker({ apiUrl, trackerKey, riotId, puuid, matchData }) {
    const resp = await httpRequest(`${apiUrl.replace(/\/$/, "")}/api/tracker/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-tracker-key": trackerKey },
      body: JSON.stringify({ matchData, myRiotId: riotId, myPuuid: puuid }),
      timeout: 30_000,
    });
    let json = {};
    try {
      json = JSON.parse(resp.body);
    } catch {
      /* non-JSON error page etc */
    }
    if (resp.statusCode === 200 && json.success) {
      const s = json.scrim || {};
      return { ok: true, message: `Uploaded: ${s.map || "match"}${s.score ? ` (${s.score})` : ""}` };
    }
    if (resp.statusCode === 409) {
      return { ok: true, duplicate: true, message: "Already uploaded \u2014 skipped duplicate." };
    }
    return {
      ok: false,
      retryable: resp.statusCode === 429 || resp.statusCode === 408 || resp.statusCode >= 500,
      message: json.error || `Upload failed (HTTP ${resp.statusCode}).`,
    };
  }

  /** Quick check used by the Setup screen's "Test connection" button. */
  async testTrackerKey(cfg) {
    if (!cfg.apiUrl || !cfg.trackerKey) return { ok: false, message: "Enter an API URL and tracker key first." };
    try {
      const resp = await httpRequest(`${cfg.apiUrl.replace(/\/$/, "")}/api/tracker/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-tracker-key": cfg.trackerKey },
        body: JSON.stringify({}),
      });
      if (resp.statusCode === 401) return { ok: false, message: "That tracker key was rejected." };
      return { ok: true, message: "Connected \u2014 tracker key accepted." };
    } catch (err) {
      return { ok: false, message: `Couldn't reach ${cfg.apiUrl}: ${err.message}` };
    }
  }
}

module.exports = RiotClient;
