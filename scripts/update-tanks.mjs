// Fetches the latest level for each tank in tanks.json from the Zonelog API
// and writes tank-data.js for the public page, plus tank-history.json for the
// 30-day charts.
//
// Needs these environment variables (stored as GitHub secrets, never in the repo):
//   ZONELOG_CLIENT_ID, ZONELOG_CLIENT_SECRET, ZONELOG_COMPANY_GUID
//
// Run: node scripts/update-tanks.mjs   (Node 20 or newer)

import { readFile, writeFile } from "node:fs/promises";

const TOKEN_URL = "https://zonelogidentity.net/connect/token";
const API = "https://api.zonelog.net/api/waternet";
// Ask for a short recent window first (the loggers record every minute, so
// it's a small request) and only look further back if it's empty.
const LOOKBACK_HOURS = [6, 48];
// A failed fetch only fails the run once a tank's last reading is this old.
const ALERT_HOURS = 2;
// History for the 30-day charts: one averaged point per half hour. Zonelog
// allows at most 7 days per request, so a fresh history fills in over a few
// runs. Recent hours are re-read each run in case a logger uploaded late.
const HISTORY_DAYS = 30, BUCKET_MIN = 30, MAX_RANGE_DAYS = 7, REFETCH_HOURS = 6;
const CONFIG = new URL("../tanks.json", import.meta.url);
const OUT = new URL("../tank-data.js", import.meta.url);
const HISTORY_OUT = new URL("../tank-history.json", import.meta.url);
const PREFIX = "window.TANK_DATA = ";

function env(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

async function getToken() {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: env("ZONELOG_CLIENT_ID"),
      client_secret: env("ZONELOG_CLIENT_SECRET"),
      scope: "AG_DatabaseAPI",
    }),
  });
  if (!res.ok) throw new Error(`Token request failed: ${res.status} ${await res.text()}`);
  return (await res.json()).access_token;
}

// Zonelog date parameters, in UTC, e.g. 2026-10-26T14:00:00
const apiDate = d => d.toISOString().slice(0, 19);

// readingDateUTC may come back without a time zone suffix; it is always UTC.
const parseUtc = s => new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s + "Z");

// Tank level in feet of water. The loggers report ftH2O, but convert in case
// the account's display units are ever changed.
function toFeet(value, units) {
  const u = (units || "").toLowerCase();
  if (u.includes("psi")) return value * 2.3067;
  if (u.includes("bar")) return value * 33.4553;
  if (u.startsWith("m")) return value * 3.28084;
  return value;
}

async function readings(token, serial, start, end) {
  const params = new URLSearchParams({
    companyGuid: env("ZONELOG_COMPANY_GUID"),
    serial,
    startDate: apiDate(start),
    endDate: apiDate(end),
  });
  const res = await fetch(`${API}/pressure?${params}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Pressure request for logger ${serial} failed: ${res.status} ${await res.text()}`);
  return (await res.json()).filter(r => r.data != null && String(r.serial) === serial);
}

async function latestReading(token, serial) {
  let rows = [], hours;
  const now = new Date();
  for (hours of LOOKBACK_HOURS) {
    rows = await readings(token, serial, new Date(now - hours * 36e5), now);
    if (rows.length) break;
  }
  if (!rows.length) throw new Error(`No pressure readings for logger ${serial} in the last ${hours} hours`);

  const latest = rows.reduce((a, b) => (parseUtc(b.readingDateUTC) > parseUtc(a.readingDateUTC) ? b : a));
  console.log(`Logger ${serial}: ${rows.length} readings in last ${hours}h; latest ${latest.data} ${latest.units} ` +
    `(channel ${latest.channelLetter}) at ${latest.readingDateUTC}`);
  return {
    level_ft: Math.round(toFeet(latest.data, latest.units) * 10) / 10,
    reading_time: parseUtc(latest.readingDateUTC).toISOString(),
  };
}

// Last published readings, so a tank keeps its previous value if one fetch fails.
async function previousReadings() {
  try {
    const text = await readFile(OUT, "utf8");
    const json = text.slice(text.indexOf(PREFIX) + PREFIX.length).trim().replace(/;$/, "");
    return Object.fromEntries(JSON.parse(json).tanks.map(t => [t.serial, t]));
  } catch {
    return {};
  }
}

// Last history, from the published page (the workflow doesn't commit it, so
// the repository doesn't grow with every run), else a local copy.
async function previousHistory() {
  try {
    if (process.env.HISTORY_URL) {
      const res = await fetch(`${process.env.HISTORY_URL}?t=${Date.now()}`);
      if (res.ok) return (await res.json()).tanks || {};
    }
  } catch {}
  try {
    return JSON.parse(await readFile(HISTORY_OUT, "utf8")).tanks || {};
  } catch {
    return {};
  }
}

// Adds the next stretch of readings to one tank's history: from just before
// where the last run stopped (or 30 days back) up to now, at most 7 days.
async function updateHistory(token, serial, old) {
  const bucket = BUCKET_MIN * 60, now = Math.floor(Date.now() / 1000);
  const floorTo = t => Math.floor(t / bucket) * bucket;
  const oldest = floorTo(now - HISTORY_DAYS * 86400);
  const from = Math.max(oldest, old?.through ? floorTo(old.through - REFETCH_HOURS * 3600) : oldest);
  const to = Math.min(from + MAX_RANGE_DAYS * 86400, now);

  const sums = new Map();
  for (const r of await readings(token, serial, new Date(from * 1000), new Date(to * 1000))) {
    const t = floorTo(parseUtc(r.readingDateUTC) / 1000);
    if (t < from) continue;
    const s = sums.get(t) || [0, 0];
    s[0] += toFeet(r.data, r.units);
    s[1]++;
    sums.set(t, s);
  }
  const points = [
    ...(old?.points || []).filter(([t]) => t >= oldest && t < from),
    ...[...sums].map(([t, [sum, n]]) => [t, Math.round((sum / n) * 10) / 10]),
  ].sort((a, b) => a[0] - b[0]);
  console.log(`Logger ${serial} history: ${points.length} points, filled through ${new Date(to * 1000).toISOString()}`);
  return { through: to, points };
}

const config = JSON.parse(await readFile(CONFIG, "utf8"));
const previous = await previousReadings();
const oldHistory = await previousHistory();
const history = {};
// A failed sign-in is handled per tank below, like any other failed fetch.
const token = await getToken().catch(err => err);
let failures = 0;

const tanks = [];
for (const t of config.tanks) {
  const tank = { ...t };
  if (!t.installing) {
    try {
      if (token instanceof Error) throw token;
      Object.assign(tank, await latestReading(token, t.serial));
    } catch (err) {
      const old = previous[t.serial];
      if (old?.level_ft != null) Object.assign(tank, { level_ft: old.level_ft, reading_time: old.reading_time });
      // A one-off Zonelog hiccup isn't worth a failure email; only fail once
      // the tank has gone without a fresh reading for a while.
      if (old?.reading_time && Date.now() - new Date(old.reading_time) < ALERT_HOURS * 36e5) {
        console.warn(`::warning::${err.message} (keeping the reading from ${old.reading_time})`);
      } else {
        failures++;
        console.error(err.message);
      }
    }

    // The chart is a nice-to-have: a failed history fetch keeps the old one
    // and never fails the run.
    history[t.serial] = oldHistory[t.serial];
    try {
      if (token instanceof Error) throw token;
      history[t.serial] = await updateHistory(token, t.serial, oldHistory[t.serial]);
    } catch (err) {
      console.warn(`::warning::History for logger ${t.serial} not updated: ${err.message}`);
    }
  }
  tanks.push(tank);
}

await writeFile(HISTORY_OUT, JSON.stringify({
  updated: new Date().toISOString(), bucket_minutes: BUCKET_MIN, tanks: history,
}));

const data = { sample: false, updated: new Date().toISOString(), notice: config.notice || "", tanks };
await writeFile(OUT,
  "// Generated by scripts/update-tanks.mjs — edit tanks.json instead.\n" +
  PREFIX + JSON.stringify(data, null, 2) + ";\n");
console.log(`Wrote tank-data.js (${tanks.length} tanks, ${failures} failed)`);
if (failures) process.exitCode = 1;
