import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { gzipSync } from "node:zlib";
import webpush from "web-push";
import {
  REPORT_TIME_ZONE,
  mostRecentCompleteWeek,
  weekContaining,
} from "./week.mjs";
const databasePath = process.env.SDG_DB_PATH || "work/sdg-operations.sqlite";
if (process.env.NODE_ENV === "production" && !process.env.SDG_DB_PATH)
  throw Error("SDG_DB_PATH must point to persistent storage in production");
mkdirSync(dirname(databasePath), { recursive: true });
export const db = new DatabaseSync(databasePath);
db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
create table if not exists pilots(id text primary key,name text not null,email text not null unique,phone text not null,home text not null,status text not null default 'Available',qual text not null default 'Current',until_text text not null default '',active integer not null default 1,archived_at text);
create table if not exists aircraft(id text primary key,tail text not null unique,type text not null,dz text not null,status text not null,time real not null default 0,cycles integer not null default 0,maint text not null default 'Current',archived_at text);
create table if not exists schedules(id text primary key,kind text not null,pilot_id text,aircraft_id text,dz text not null,start_at text not null,end_at text not null,status text not null default 'Scheduled',notes text,archived_at text);
create table if not exists timeoff(id text primary key,pilot_id text not null,start_date text not null,end_date text not null,reason text not null,notes text,status text not null default 'Pending',created_at text not null);
create table if not exists maintenance(id text primary key,aircraft_id text not null,item text not null,due text not null,remaining real not null,warning real not null,status text not null,completed_at text,archived_at text);
create table if not exists squawks(id text primary key,aircraft_id text not null,pilot_id text not null,dz text not null,description text not null,severity text not null,status text not null default 'Open',aircraft_time real,corrective_action text,created_at text not null,closed_at text,archived_at text);
create table if not exists flight_records(id text primary key,aircraft_id text not null,pilot_id text not null,dz text not null,flight_date text not null,start_time real not null,end_time real not null,total_time real not null,start_cycles integer,end_cycles integer,total_cycles integer,loads integer not null,fuel real,oil real,notes text,created_at text not null);
create table if not exists flight_revisions(id text primary key,record_id text not null,old_value text not null,new_value text not null,reason text not null,created_at text not null);
create table if not exists notifications(id text primary key,title text not null,body text not null,read_at text,created_at text not null);
create table if not exists documents(id text primary key,folder text not null,file_name text not null,mime_type text not null,image_data text not null,week_ending text,uploaded_by text not null,created_at text not null,archived_at text);
create table if not exists audit_logs(id text primary key,action text not null,entity text not null,entity_id text,old_value text,new_value text,actor_role text not null,created_at text not null);`);
db.exec(`create table if not exists users(id text primary key,email text not null unique,name text not null,role text not null,pilot_id text,active integer not null default 1,password_hash text not null,must_change_password integer not null default 1,created_at text not null,updated_at text not null);
create table if not exists sessions(token text primary key,user_id text not null,expires_at text not null,created_at text not null,foreign key(user_id) references users(id) on delete cascade);`);
db.exec(`create table if not exists engines(
  id text primary key,aircraft_id text not null,position text not null,model text not null,
  serial_number text not null,baseline_ttsn real not null,baseline_csn real not null,
  baseline_ttsoh real not null default 0,baseline_tcsoh real not null default 0,
  baseline_starts integer not null,baseline_flights integer not null,cycle_basis text not null default 'flights',
  tracking_start_date text not null,source_reference text,status text not null default 'Active',
  created_at text not null,archived_at text
);
create table if not exists engine_components(
  id text primary key,engine_id text not null,description text not null,part_number text not null,
  serial_number text not null,max_cycles real not null,baseline_component_cycles real not null,
  baseline_engine_starts integer not null,baseline_engine_flights integer not null,
  acf real,fcf real,warning_cycles real not null default 250,source_reference text not null,
  source_verified integer not null default 0,installation_date text not null,maintenance_record text,
  removed_at text,removed_details text,created_at text not null,archived_at text
);
create table if not exists flight_engine_operations(
  id text primary key,flight_record_id text not null,engine_id text not null,
  starts integer not null,flights integer not null,created_at text not null,
  unique(flight_record_id,engine_id)
);`);
db.exec(
  `create table if not exists notification_reads(notification_id text not null,user_id text not null,read_at text not null,primary key(notification_id,user_id),foreign key(notification_id) references notifications(id) on delete cascade,foreign key(user_id) references users(id) on delete cascade);`,
);
db.exec(
  `create table if not exists notification_recipients(notification_id text not null,user_id text not null,primary key(notification_id,user_id),foreign key(notification_id) references notifications(id) on delete cascade,foreign key(user_id) references users(id) on delete cascade);`,
);
db.exec(`create table if not exists app_settings(key text primary key,value text not null);
create table if not exists push_subscriptions(
  endpoint text primary key,user_id text not null,p256dh text not null,auth text not null,
  created_at text not null,updated_at text not null,
  foreign key(user_id) references users(id) on delete cascade
);
create table if not exists maintenance_alerts(
  maintenance_id text not null,alert_level text not null,due_signature text not null,
  created_at text not null,primary key(maintenance_id,alert_level,due_signature),
  foreign key(maintenance_id) references maintenance(id) on delete cascade
);
create table if not exists maintenance_history(
  id text primary key,maintenance_id text not null,aircraft_id text not null,
  item text not null,component text,completed_at text not null,
  hours_at_completion real,cycles_at_completion integer,notes text,
  completed_by text not null,created_at text not null
);`);
let vapidPublicKey = db.prepare("select value from app_settings where key='vapid_public_key'").get()?.value;
let vapidPrivateKey = db.prepare("select value from app_settings where key='vapid_private_key'").get()?.value;
if (!vapidPublicKey || !vapidPrivateKey) {
  const generated = webpush.generateVAPIDKeys();
  vapidPublicKey = generated.publicKey;
  vapidPrivateKey = generated.privateKey;
  const saveSetting = db.prepare("insert or replace into app_settings(key,value) values(?,?)");
  saveSetting.run("vapid_public_key", vapidPublicKey);
  saveSetting.run("vapid_private_key", vapidPrivateKey);
}
webpush.setVapidDetails("mailto:operations@sdgops.com", vapidPublicKey, vapidPrivateKey);
if (
  !db
    .prepare("pragma table_info(timeoff)")
    .all()
    .some((x) => x.name === "archived_at")
)
  db.exec("alter table timeoff add column archived_at text");
for (const [table, column, type] of [
  ["aircraft", "image_data", "text"],
  ["aircraft", "hobbs", "real"],
  ["aircraft", "ttsn", "real"],
  ["aircraft", "tcsn", "integer"],
  ["aircraft", "engine_ttsn", "real"],
  ["aircraft", "engine_tcsn", "integer"],
  ["aircraft", "engine_ttsoh", "real"],
  ["aircraft", "engine_tcsoh", "integer"],
  ["aircraft", "engine1_tsmoh", "real"],
  ["aircraft", "engine1_tshsi", "real"],
  ["aircraft", "engine1_tcsoh", "integer"],
  ["aircraft", "engine1_ttsn", "real"],
  ["aircraft", "engine1_tcsn", "integer"],
  ["aircraft", "engine2_tsmoh", "real"],
  ["aircraft", "engine2_tshsi", "real"],
  ["aircraft", "engine2_tcsoh", "integer"],
  ["aircraft", "engine2_ttsn", "real"],
  ["aircraft", "engine2_tcsn", "integer"],
  ["pilots", "medical_class", "text"],
  ["pilots", "medical_expiration", "text"],
  ["pilots", "flight_review_due", "text"],
  ["pilots", "certificate_type", "text"],
  ["pilots", "notes", "text"],
  ["maintenance", "due_kind", "text"],
  ["maintenance", "component", "text"],
  ["maintenance", "due_time_basis", "text"],
  ["maintenance", "due_cycle_basis", "text"],
  ["maintenance", "due_hours", "real"],
  ["maintenance", "due_date", "text"],
  ["maintenance", "warning_hours", "real"],
  ["maintenance", "warning_days", "integer"],
  ["maintenance", "due_cycles", "integer"],
  ["maintenance", "warning_cycles", "integer"],
  ["maintenance", "warning2_hours", "real"],
  ["maintenance", "warning2_days", "integer"],
  ["maintenance", "warning2_cycles", "integer"],
  ["maintenance", "remaining_label", "text"],
  ["maintenance", "interval_hours", "real"],
  ["maintenance", "interval_days", "integer"],
  ["maintenance", "interval_months", "integer"],
  ["maintenance", "interval_cycles", "integer"],
  ["flight_records", "archived_at", "text"],
  ["engines", "baseline_ttsoh", "real"],
  ["engines", "baseline_tcsoh", "real"],
])
  if (
    !db
      .prepare(`pragma table_info(${table})`)
      .all()
      .some((x) => x.name === column)
  )
    db.exec(`alter table ${table} add column ${column} ${type}`);
if (!db.prepare("select count(*) n from pilots").get().n) {
  const pp = db.prepare(
    "insert into pilots(id,name,email,phone,home,status,qual,until_text,active,archived_at) values(?,?,?,?,?,?,?,?,?,null)",
  );
  [
    [
      "p1",
      "Corey Anderson",
      "corey@sdgops.com",
      "(404) 555-0128",
      "Georgia",
      "Flying today",
      "Current",
      "Medical · 184 days",
      1,
    ],
    [
      "p2",
      "Jamie Rivera",
      "jamie@sdgops.com",
      "(205) 555-0142",
      "Alabama",
      "Flying today",
      "Due soon",
      "Flight review · 24 days",
      1,
    ],
    [
      "p3",
      "Morgan Lee",
      "morgan@sdgops.com",
      "(615) 555-0119",
      "Tennessee",
      "Weather hold",
      "Current",
      "Medical · 213 days",
      1,
    ],
    [
      "p4",
      "Taylor Brooks",
      "taylor@sdgops.com",
      "(470) 555-0177",
      "Georgia",
      "Available",
      "Expired",
      "Company check · 6 days ago",
      1,
    ],
  ]
    .filter((x) => process.env.NODE_ENV !== "production" || x[0] === "p1")
    .forEach((x) => pp.run(...x));
}
if (!db.prepare("select count(*) n from aircraft").get().n) {
  const aa = db.prepare(
    "insert into aircraft(id,tail,type,dz,status,time,cycles,maint,archived_at) values(?,?,?,?,?,?,?,?,null)",
  );
  [
    [
      "a1",
      "N750VX",
      "PAC 750",
      "Georgia",
      "Available",
      12487.3,
      8439,
      "Current",
    ],
    [
      "a2",
      "N216PK",
      "PAC 750",
      "Alabama",
      "Available",
      6284.1,
      4200,
      "Current",
    ],
    [
      "a3",
      "N121PM",
      "Twin Otter",
      "Tennessee",
      "Available",
      8921.8,
      6910,
      "Current",
    ],
  ].forEach((x) => aa.run(...x));
}
db.prepare(
  "update aircraft set hobbs=coalesce(hobbs,time),ttsn=coalesce(ttsn,time),tcsn=coalesce(tcsn,cycles)",
).run();
// Remove only the discontinued photo-import records. Manually created reminders use unrelated IDs.
db.prepare("delete from maintenance where id like 'import-n121pm-%'").run();
const hashPassword = (password) => {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
};
const passwordMatches = (password, stored) => {
  const [salt, expectedHex] = String(stored).split(":");
  if (!salt || !expectedHex) return false;
  const actual = scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};
if (!db.prepare("select count(*) n from users").get().n) {
  if (
    process.env.NODE_ENV === "production" &&
    !process.env.SDG_INITIAL_ADMIN_PASSWORD
  )
    throw Error("SDG_INITIAL_ADMIN_PASSWORD is required on first deployment");
  if (
    process.env.NODE_ENV === "production" &&
    process.env.SDG_INITIAL_ADMIN_PASSWORD.length < 12
  )
    throw Error("SDG_INITIAL_ADMIN_PASSWORD must be at least 12 characters");
  const timestamp = new Date().toISOString();
  db.prepare(
    "insert into users(id,email,name,role,pilot_id,active,password_hash,must_change_password,created_at,updated_at) values(?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "u1",
    "corey@sdgops.com",
    "Corey Anderson",
    "administrator",
    "p1",
    1,
    hashPassword(process.env.SDG_INITIAL_ADMIN_PASSWORD || "ChangeMe123!"),
    1,
    timestamp,
    timestamp,
  );
}
if (
  process.env.NODE_ENV === "production" &&
  db
    .prepare("select password_hash from users where active=1")
    .all()
    .some((user) => passwordMatches("ChangeMe123!", user.password_hash))
)
  throw Error(
    "An active account still uses the development password. Change it before deployment.",
  );
db.prepare(
  "insert or ignore into notification_recipients(notification_id,user_id) select n.id,u.id from notifications n join users u on u.role='administrator'",
).run();
if (
  process.env.NODE_ENV !== "production" &&
  !db.prepare("select count(*) n from schedules").get().n
) {
  const s = db.prepare("insert into schedules values(?,?,?,?,?,?,?,?,?,null)");
  [
    [
      "s1",
      "pilot",
      "p1",
      "a1",
      "Georgia",
      "2026-09-02T08:00",
      "2026-09-02T17:00",
      "Confirmed",
      "",
    ],
    [
      "s2",
      "pilot",
      "p2",
      "a2",
      "Alabama",
      "2026-09-02T08:00",
      "2026-09-02T17:00",
      "Confirmed",
      "",
    ],
    [
      "s3",
      "pilot",
      "p3",
      "a3",
      "Tennessee",
      "2026-09-02T08:00",
      "2026-09-02T17:00",
      "Scheduled",
      "Weather dependent",
    ],
  ].forEach((x) => s.run(...x));
}
const tables = new Set([
  "pilots",
  "aircraft",
  "schedules",
  "timeoff",
  "maintenance",
  "engines",
  "engine_components",
  "squawks",
  "flight_records",
  "documents",
  "notifications",
  "audit_logs",
]);
const permissions = {
  pilots: ["administrator", "chief_pilot"],
  aircraft: [
    "administrator",
    "chief_pilot",
    "maintenance",
    "drop_zone_manager",
  ],
  schedules: ["administrator", "chief_pilot", "drop_zone_manager", "maintenance"],
  timeoff: ["administrator", "chief_pilot", "pilot"],
  maintenance: ["administrator", "maintenance"],
  engines: ["administrator", "maintenance"],
  engine_components: ["administrator", "maintenance"],
  squawks: ["administrator", "maintenance", "pilot"],
  flight_records: ["administrator", "chief_pilot", "pilot"],
  documents: ["administrator", "chief_pilot", "maintenance", "pilot"],
};
const validRoles = new Set([
  "administrator",
  "owner",
  "chief_pilot",
  "maintenance",
  "drop_zone_manager",
  "pilot",
]);
const reportRoles = new Set(["owner", "administrator", "chief_pilot"]);
const now = () => new Date().toISOString();
const AUDIT_LIMIT = 200;
const audit = (action, entity, id, oldV, newV, role) =>
  db
    .prepare("insert into audit_logs values(?,?,?,?,?,?,?,?)")
    .run(
      randomUUID(),
      action,
      entity,
      id,
      oldV ? JSON.stringify(redactAuditValue(oldV)) : null,
      newV ? JSON.stringify(redactAuditValue(newV)) : null,
      role,
      now(),
    );
function redactAuditValue(value) {
  if (Array.isArray(value)) return value.map((item) => redactAuditValue(item));
  if (!value || typeof value !== "object") return value;
  const copy = {};
  for (const [key, val] of Object.entries(value)) {
    if (isOmittedAuditField(key, val)) continue;
    copy[key] = val && typeof val === "object" ? redactAuditValue(val) : val;
  }
  return copy;
}
function isOmittedAuditField(key, val) {
  if (key === "image_data") return true;
  if (typeof val !== "string") return false;
  if (val.includes(";base64,") && val.length > 128) return true;
  return val.length > 8000 && /^[A-Za-z0-9+/=\s]+$/.test(val.slice(0, 160));
}
function shrinkAuditJson(raw) {
  if (raw == null) return null;
  const text = String(raw);
  if (
    text.length <= 4000 &&
    !text.includes("image_data") &&
    !text.includes(";base64,")
  )
    return text;
  const compact = text
    .replace(/"image_data"\s*:\s*"(?:\\.|[^"\\])*"/g, '"image_data":null')
    .replace(
      /"data:[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+;base64,(?:\\.|[^"\\])*"/g,
      '"[omitted]"',
    );
  if (compact.length > 48000) return null;
  try {
    return JSON.stringify(redactAuditValue(JSON.parse(compact)));
  } catch {
    return compact.includes("image_data") || compact.includes(";base64,")
      ? null
      : compact;
  }
}
function recentAuditLogs() {
  return db
    .prepare(
      `select id, action, entity, entity_id, actor_role, created_at,
        case when coalesce(length(old_value), 0) > 32000 then null else old_value end as old_value,
        case when coalesce(length(new_value), 0) > 32000 then null else new_value end as new_value
       from audit_logs order by created_at desc limit ${AUDIT_LIMIT}`,
    )
    .all()
    .map((row) => ({
      ...row,
      old_value: shrinkAuditJson(row.old_value),
      new_value: shrinkAuditJson(row.new_value),
    }));
}
function rowsWithoutImage(table) {
  const columns = db
    .prepare(`pragma table_info(${table})`)
    .all()
    .map((column) => column.name)
    .filter((name) => name !== "image_data")
    .map((name) => `"${name}"`)
    .join(",");
  return db
    .prepare(
      `select ${columns},
        case when coalesce(length(image_data), 0) > 0 then 1 else 0 end as has_image,
        coalesce(length(image_data), 0) || ':' ||
          coalesce(unicode(substr(image_data, -1, 1)), 0) || ':' ||
          coalesce(unicode(substr(image_data, -12, 1)), 0) as image_version
       from ${table} where archived_at is null`,
    )
    .all();
}
function canReadStoredImage(resource, role) {
  if (resource === "aircraft") return true;
  if (resource === "documents") return role !== "pilot";
  return false;
}
function decodeStoredImage(value) {
  const match = /^data:[^;,]*;base64,([\s\S]+)$/.exec(String(value || ""));
  if (!match) return null;
  const bytes = Buffer.from(match[1], "base64");
  return bytes.length ? bytes : null;
}
function storedImageType(value, fallback) {
  const match = /^data:([^;,]+);base64,/i.exec(String(value || ""));
  const type = String(match?.[1] || fallback || "").toLowerCase();
  if (/^image\/[a-z0-9.+-]+$/.test(type) && type !== "image/svg+xml")
    return type;
  return "application/octet-stream";
}
function sendStoredImage(res, resource, id, role) {
  if (!canReadStoredImage(resource, role))
    return json(res, 403, {
      error: `${role} is not authorized for this action`,
    });
  const row =
    resource === "documents"
      ? db
          .prepare(
            "select image_data, mime_type from documents where id=? and archived_at is null",
          )
          .get(id)
      : db
          .prepare(
            "select image_data from aircraft where id=? and archived_at is null",
          )
          .get(id);
  if (!row?.image_data) return json(res, 404, { error: "Image not found" });
  const bytes = decodeStoredImage(row.image_data);
  if (!bytes) return json(res, 404, { error: "Image not found" });
  res.writeHead(200, {
    "content-type": storedImageType(row.image_data, row.mime_type),
    "cache-control": "private, no-store",
    vary: "authorization",
    "x-content-type-options": "nosniff",
    "content-length": bytes.length,
  });
  res.end(bytes);
}
function json(res, status, data) {
  const encoded = JSON.stringify(data);
  const body = Buffer.from(encoded ?? "");
  const headers = {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  const accept = String(res.req?.headers?.["accept-encoding"] || "");
  if (body.length >= 1024 && /\bgzip\b/i.test(accept)) {
    const compressed = gzipSync(body);
    res.writeHead(status, {
      ...headers,
      "content-encoding": "gzip",
      vary: "accept-encoding",
      "content-length": compressed.length,
    });
    res.end(compressed);
    return;
  }
  res.writeHead(status, headers);
  res.end(body);
}
async function body(req) {
  if (req.parsedBody) return req.parsedBody;
  let s = "";
  for await (const c of req) s += c;
  if (s.length > 8e6) throw Error("Request too large");
  return s ? JSON.parse(s) : {};
}
function publicUser(user) {
  if (!user) return null;
  const { password_hash, ...safe } = user;
  return safe;
}
export function createAccount({
  name,
  email,
  role,
  password,
  pilotId = null,
  mustChangePassword = true,
}) {
  if (!name || !String(name).trim()) throw Error("name is required");
  if (!email || !String(email).trim()) throw Error("email is required");
  if (!validRoles.has(role)) throw Error("Invalid role");
  if (String(password || "").length < 10)
    throw Error("Temporary password must be at least 10 characters");
  const normalized = String(email).trim().toLowerCase();
  if (db.prepare("select id from users where lower(email)=lower(?)").get(normalized))
    throw Error("An account with this email already exists");
  const id = randomUUID(),
    timestamp = now();
  db.prepare("insert into users values(?,?,?,?,?,?,?,?,?,?)").run(
    id,
    normalized,
    String(name).trim(),
    role,
    pilotId || null,
    1,
    hashPassword(password),
    mustChangePassword ? 1 : 0,
    timestamp,
    timestamp,
  );
  return publicUser(db.prepare("select * from users where id=?").get(id));
}
export function weeklyPilotReport(start, end) {
  const rows = db
    .prepare(
      `select p.id as pilot_id, p.name as name, f.flight_date as flight_date,
              coalesce(sum(f.loads), 0) as loads
       from pilots p
       left join flight_records f
         on f.pilot_id = p.id
        and f.archived_at is null
        and f.loads > 0
        and f.flight_date >= ?
        and f.flight_date <= ?
       where p.archived_at is null
          or p.id in (
            select pilot_id from flight_records
            where archived_at is null and loads > 0
              and flight_date >= ? and flight_date <= ?
          )
       group by p.id, p.name, f.flight_date
       order by p.name, f.flight_date`,
    )
    .all(start, end, start, end);
  const byPilot = new Map();
  for (const row of rows) {
    let pilot = byPilot.get(row.pilot_id);
    if (!pilot) {
      pilot = {
        pilot_id: row.pilot_id,
        name: row.name,
        days_flown: 0,
        total_loads: 0,
        days: [],
      };
      byPilot.set(row.pilot_id, pilot);
    }
    if (!row.flight_date) continue;
    const loads = Number(row.loads);
    pilot.days.push({ date: row.flight_date, loads });
    pilot.days_flown += 1;
    pilot.total_loads += loads;
  }
  const pilots = [...byPilot.values()].sort(
    (a, b) => b.total_loads - a.total_loads || a.name.localeCompare(b.name),
  );
  return {
    start,
    end,
    time_zone: REPORT_TIME_ZONE,
    pilots,
    totals: {
      days_flown: pilots.reduce((sum, pilot) => sum + pilot.days_flown, 0),
      total_loads: pilots.reduce((sum, pilot) => sum + pilot.total_loads, 0),
    },
  };
}
function authenticatedUser(req) {
  const token = String(req.headers.authorization || "").replace(/^Bearer /, "");
  if (!token) return null;
  return db
    .prepare(
      "select u.* from sessions s join users u on u.id=s.user_id where s.token=? and s.expires_at>? and u.active=1",
    )
    .get(token, now());
}
export function handler(req, res) {
  (async () => {
    if (req.method === "OPTIONS") return json(res, 204, {});
    const u = new URL(req.url, "http://local"),
      parts = u.pathname.split("/").filter(Boolean);
    if (parts[0] !== "api") return json(res, 404, { error: "Not found" });
    if (u.pathname === "/api/auth/login" && req.method === "POST") {
      const d = await body(req);
      const user = db
        .prepare("select * from users where lower(email)=lower(?)")
        .get(String(d.email || "").trim());
      if (
        !user ||
        !user.active ||
        !passwordMatches(String(d.password || ""), user.password_hash)
      )
        return json(res, 401, { error: "Email or password is incorrect" });
      const token = randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();
      db.prepare("insert into sessions values(?,?,?,?)").run(
        token,
        user.id,
        expiresAt,
        now(),
      );
      return json(res, 200, { token, user: publicUser(user) });
    }
    const currentUser = authenticatedUser(req);
    if (!currentUser) return json(res, 401, { error: "Please sign in" });
    if (u.pathname === "/api/auth/me" && req.method === "GET")
      return json(res, 200, publicUser(currentUser));
    if (u.pathname === "/api/auth/logout" && req.method === "POST") {
      const token = String(req.headers.authorization).replace(/^Bearer /, "");
      db.prepare("delete from sessions where token=?").run(token);
      return json(res, 200, { ok: true });
    }
    if (u.pathname === "/api/auth/password" && req.method === "POST") {
      const d = await body(req);
      if (String(d.password || "").length < 10)
        throw Error("Password must be at least 10 characters");
      db.prepare(
        "update users set password_hash=?, must_change_password=0, updated_at=? where id=?",
      ).run(hashPassword(d.password), now(), currentUser.id);
      return json(
        res,
        200,
        publicUser(db.prepare("select * from users where id=?").get(currentUser.id)),
      );
    }
    if (u.pathname === "/api/push/public-key" && req.method === "GET")
      return json(res, 200, { public_key: vapidPublicKey });
    if (u.pathname === "/api/push/status" && req.method === "GET") {
      const count = db
        .prepare("select count(*) count from push_subscriptions where user_id=?")
        .get(currentUser.id).count;
      return json(res, 200, { enabled: count > 0, devices: count });
    }
    if (u.pathname === "/api/push/subscribe" && req.method === "POST") {
      const d = await body(req), subscription = d.subscription || d;
      required(subscription, ["endpoint", "keys"]);
      required(subscription.keys, ["p256dh", "auth"]);
      const timestamp = now();
      db.prepare(
        `insert into push_subscriptions(endpoint,user_id,p256dh,auth,created_at,updated_at)
         values(?,?,?,?,?,?) on conflict(endpoint) do update set
         user_id=excluded.user_id,p256dh=excluded.p256dh,auth=excluded.auth,updated_at=excluded.updated_at`,
      ).run(
        String(subscription.endpoint),
        currentUser.id,
        String(subscription.keys.p256dh),
        String(subscription.keys.auth),
        timestamp,
        timestamp,
      );
      return json(res, 201, { ok: true });
    }
    if (u.pathname === "/api/push/unsubscribe" && req.method === "POST") {
      const d = await body(req);
      if (d.endpoint)
        db.prepare("delete from push_subscriptions where endpoint=? and user_id=?").run(
          String(d.endpoint), currentUser.id,
        );
      else db.prepare("delete from push_subscriptions where user_id=?").run(currentUser.id);
      return json(res, 200, { ok: true });
    }
    const role = currentUser.role;
    if (
      parts[1] === "notifications" &&
      parts[2] === "read-all" &&
      req.method === "POST"
    ) {
      db.prepare(
        "insert or replace into notification_reads(notification_id,user_id,read_at) select notification_id,user_id,? from notification_recipients where user_id=?",
      ).run(now(), currentUser.id);
      return json(res, 200, { ok: true });
    }
    if (
      parts[1] === "notifications" &&
      parts[2] &&
      parts[3] === "read" &&
      req.method === "POST"
    ) {
      const exists = db
        .prepare(
          "select 1 from notification_recipients where notification_id=? and user_id=?",
        )
        .get(parts[2], currentUser.id);
      if (!exists) return json(res, 404, { error: "Notification not found" });
      db.prepare("insert or replace into notification_reads values(?,?,?)").run(
        parts[2],
        currentUser.id,
        now(),
      );
      return json(res, 200, { ok: true });
    }
    if (parts[1] === "users") {
      if (role !== "administrator")
        return json(res, 403, { error: "Administrator access required" });
      if (req.method === "GET")
        return json(
          res,
          200,
          db.prepare("select * from users order by name").all().map(publicUser),
        );
      if (req.method === "POST") {
        const d = await body(req);
        required(d, ["name", "email", "role", "password"]);
        if (!validRoles.has(d.role)) throw Error("Invalid role");
        const created = createAccount({
          name: d.name,
          email: d.email,
          role: d.role,
          password: d.password,
          pilotId: d.pilot_id || null,
          mustChangePassword: !(
            d.must_change_password === 0 || d.must_change_password === false
          ),
        });
        audit(
          "create",
          "user",
          created.id,
          null,
          { name: d.name, email: d.email, role: d.role },
          role,
        );
        return json(res, 201, created);
      }
      if ((req.method === "PUT" || req.method === "PATCH") && parts[2]) {
        const old = db.prepare("select * from users where id=?").get(parts[2]);
        if (!old) return json(res, 404, { error: "Account not found" });
        const d = await body(req);
        if (d.role && !validRoles.has(d.role)) throw Error("Invalid role");
        if (old.id === currentUser.id && Number(d.active) === 0)
          throw Error("You cannot deactivate your own account");
        const next = { ...old, ...d, updated_at: now() };
        let passwordHash = old.password_hash;
        let mustChange = d.must_change_password ?? old.must_change_password;
        if (d.password) {
          if (String(d.password).length < 10)
            throw Error("Temporary password must be at least 10 characters");
          passwordHash = hashPassword(d.password);
          mustChange =
            d.must_change_password === 0 || d.must_change_password === false
              ? 0
              : 1;
          db.prepare("delete from sessions where user_id=?").run(old.id);
        }
        db.prepare(
          "update users set name=?,email=?,role=?,pilot_id=?,active=?,password_hash=?,must_change_password=?,updated_at=? where id=?",
        ).run(
          next.name,
          String(next.email).trim().toLowerCase(),
          next.role,
          next.pilot_id || null,
          Number(next.active),
          passwordHash,
          Number(mustChange),
          next.updated_at,
          old.id,
        );
        audit(
          "update",
          "user",
          old.id,
          publicUser(old),
          publicUser(next),
          role,
        );
        return json(
          res,
          200,
          publicUser(db.prepare("select * from users where id=?").get(old.id)),
        );
      }
      return json(res, 405, { error: "Method not allowed" });
    }
    if (u.pathname === "/api/state" && req.method === "GET") {
      const state = {};
      for (const t of tables) {
        if (role === "pilot" && (t === "documents" || t === "audit_logs"))
          continue;
        if (t === "audit_logs") state[t] = recentAuditLogs();
        else if (t === "documents" || t === "aircraft")
          state[t] = rowsWithoutImage(t);
        else
          state[t] = db
            .prepare(
              `select * from ${t} where ${t === "notifications" ? "1=1" : "archived_at is null"}`,
            )
            .all();
      }
      state.pilots = state.pilots.map((p) => ({
        ...p,
        flight_stats: db
          .prepare(
            "select count(distinct flight_date) days_flown,coalesce(sum(total_time),0) flight_hours,coalesce(sum(loads),0) loads,max(flight_date) last_flight from flight_records where pilot_id=?",
          )
          .get(p.id),
      }));
      state.flight_records = state.flight_records.map((record) => ({
        ...record,
        engine_operations: db
          .prepare(
            "select engine_id,starts,flights from flight_engine_operations where flight_record_id=? order by engine_id",
          )
          .all(record.id),
      }));
      state.maintenance_history = ["administrator", "maintenance"].includes(role)
        ? db.prepare(
            `select h.*,a.tail from maintenance_history h
             left join aircraft a on a.id=h.aircraft_id
             order by h.completed_at desc,h.created_at desc`,
          ).all()
        : [];
      state.engines = state.engines.map((engine) => {
        const activity = db
          .prepare(
            `select coalesce(sum(o.starts),0) starts,coalesce(sum(o.flights),0) flights,
             coalesce(sum(f.total_time),0) hours,coalesce(sum(f.total_cycles),0) cycles
             from flight_engine_operations o
             join flight_records f on f.id=o.flight_record_id
             where o.engine_id=? and f.archived_at is null and f.flight_date>=?`,
          )
          .get(engine.id, engine.tracking_start_date),
          starts = Number(engine.baseline_starts) + Number(activity.starts),
          flights = Number(engine.baseline_flights) + Number(activity.flights),
          csnDelta = Number(activity.cycles);
        return {
          ...engine,
          current_ttsn: Number(engine.baseline_ttsn) + Number(activity.hours),
          current_csn: Number(engine.baseline_csn) + csnDelta,
          current_ttsoh: Number(engine.baseline_ttsoh || 0) + Number(activity.hours),
          current_tcsoh: Number(engine.baseline_tcsoh || 0) + csnDelta,
          total_starts: starts,
          total_flights: flights,
          tracked_hours: Number(activity.hours),
        };
      });
      const engineById = new Map(state.engines.map((engine) => [engine.id, engine]));
      state.engine_components = state.engine_components.map((component) => {
        const engine = engineById.get(component.engine_id),
          factorsComplete = Number(component.acf) > 0 && Number(component.fcf) > 0,
          startsDelta = Math.max(
            0,
            Number(engine?.total_starts || 0) - Number(component.baseline_engine_starts),
          ),
          flightsDelta = Math.max(
            0,
            Number(engine?.total_flights || 0) - Number(component.baseline_engine_flights),
          ),
          equivalentCycles = factorsComplete && flightsDelta >= startsDelta
            ? (
                startsDelta +
                (flightsDelta - startsDelta) / Number(component.acf)
              ) * Number(component.fcf)
            : null,
          currentCycles = equivalentCycles == null
            ? null
            : Number(component.baseline_component_cycles) + equivalentCycles,
          remainingCycles = currentCycles == null
            ? null
            : Number(component.max_cycles) - currentCycles,
          percentRemaining = remainingCycles == null || !Number(component.max_cycles)
            ? null
            : Math.max(0, (remainingCycles / Number(component.max_cycles)) * 100),
          verified = Boolean(
            component.source_verified &&
              component.source_reference &&
              factorsComplete &&
              Number(component.max_cycles) > 0,
          );
        return {
          ...component,
          starts_since_baseline: startsDelta,
          flights_since_baseline: flightsDelta,
          equivalent_cycles_since_baseline: equivalentCycles,
          current_cycles: currentCycles,
          remaining_cycles: remainingCycles,
          percent_remaining: percentRemaining,
          verification_status: verified ? "Verified" : "Unverified — review required",
          life_status: !verified || remainingCycles == null
            ? "Unverified"
            : remainingCycles <= 0
              ? "Limit reached"
              : remainingCycles <= Number(component.warning_cycles)
                ? "Approaching limit"
                : "Normal",
        };
      });
      state.engine_component_history = ["administrator", "maintenance"].includes(role)
        ? db
            .prepare(
              "select * from engine_components where archived_at is not null order by archived_at desc",
            )
            .all()
        : [];
      const aircraftById = new Map(state.aircraft.map((a) => [a.id, a]));
      state.maintenance = state.maintenance.map((item) => {
        const aircraft = aircraftById.get(item.aircraft_id),
          component = ["engine", "engine1", "engine2"].includes(item.component)
            ? item.component
            : "airframe",
          timeBasis = ["hobbs", "ttsn", "engine_ttsn", "engine_ttsoh"].includes(
            item.due_time_basis,
          )
            ? item.due_time_basis
            : "ttsn",
          cycleBasis = ["tcsn", "engine_tcsn", "engine_tcsoh"].includes(
            item.due_cycle_basis,
          )
            ? item.due_cycle_basis
            : "tcsn",
          enginePrefix = component === "engine1"
            ? "engine1"
            : component === "engine2"
              ? "engine2"
              : "engine",
          trackedTime = timeBasis === "hobbs"
            ? Number(aircraft?.hobbs ?? aircraft?.time ?? 0)
            : timeBasis === "engine_ttsn"
              ? Number(aircraft?.[`${enginePrefix}_ttsn`] ?? 0)
              : timeBasis === "engine_ttsoh"
                ? Number(
                    aircraft?.[`${enginePrefix}_ttsoh`] ??
                      aircraft?.[`${enginePrefix}_tsmoh`] ??
                      0,
                  )
                : Number(aircraft?.ttsn ?? aircraft?.time ?? 0),
          timeLabel = timeBasis === "hobbs"
            ? "Hobbs"
            : timeBasis === "engine_ttsn"
              ? "Engine TTSN"
              : timeBasis === "engine_ttsoh"
                ? "Engine TTSOH"
                : "TTSN",
          totalCycles = cycleBasis === "engine_tcsn"
            ? Number(aircraft?.[`${enginePrefix}_tcsn`] ?? 0)
            : cycleBasis === "engine_tcsoh"
              ? Number(aircraft?.[`${enginePrefix}_tcsoh`] ?? 0)
              : Number(aircraft?.tcsn ?? aircraft?.cycles ?? 0),
          cycleLabel = cycleBasis === "engine_tcsn"
            ? "Engine TCSN"
            : cycleBasis === "engine_tcsoh"
              ? "Engine TCSOH"
              : "TCSN",
          hoursLeft = item.due_hours == null
            ? null
            : Number(item.due_hours) - trackedTime,
          cyclesLeft = item.due_cycles == null
            ? null
            : Number(item.due_cycles) - totalCycles,
          daysLeft = !item.due_date
            ? null
            : Math.ceil(
                (new Date(`${item.due_date}T23:59:59`).getTime() - Date.now()) /
                  86400000,
              ),
          overdue =
            (hoursLeft != null && hoursLeft <= 0) ||
            (daysLeft != null && daysLeft <= 0) ||
            (cyclesLeft != null && cyclesLeft <= 0),
          soon =
            (hoursLeft != null && hoursLeft <= 100) ||
            (daysLeft != null && daysLeft <= 365) ||
            (cyclesLeft != null && cyclesLeft <= 100),
          remainingParts = [
            hoursLeft == null ? null : `${hoursLeft.toFixed(1)} hr ${timeLabel}`,
            daysLeft == null ? null : `${daysLeft} days`,
            cyclesLeft == null ? null : `${cyclesLeft} cycles ${cycleLabel}`,
          ].filter(Boolean),
          remainingValues = [hoursLeft, daysLeft, cyclesLeft].filter(
            (value) => value != null,
          ),
          urgencyRatios = [
            hoursLeft == null
              ? null
              : hoursLeft / Math.max(Number(item.interval_hours || item.warning_hours || 100), 1),
            daysLeft == null
              ? null
              : daysLeft / Math.max(
                  Number(item.interval_days || (item.interval_months ? item.interval_months * 30.4375 : 0) || item.warning_days || 365),
                  1,
                ),
            cyclesLeft == null
              ? null
              : cyclesLeft / Math.max(Number(item.interval_cycles || item.warning_cycles || 1000), 1),
          ].filter((value) => value != null),
          urgencyScore = urgencyRatios.length ? Math.min(...urgencyRatios) : 1000000000000;
        return {
          ...item,
          component,
          due_time_basis: timeBasis,
          due_cycle_basis: cycleBasis,
          remaining: remainingValues.length ? Math.min(...remainingValues) : 0,
          remaining_label: remainingParts.join(" / ") || "No due limit set",
          hours_remaining: hoursLeft,
          days_remaining: daysLeft,
          cycles_remaining: cyclesLeft,
          urgency_score: urgencyScore,
          status: overdue
            ? "Overdue"
            : soon
              ? "Due soon"
              : remainingParts.length
                ? "OK"
                : "Tracking",
        };
      });
      state.notifications = state.notifications
        .filter((notification) =>
          db
            .prepare(
              "select 1 from notification_recipients where notification_id=? and user_id=?",
            )
            .get(notification.id, currentUser.id),
        )
        .map((notification) => ({
          ...notification,
          read_at:
            db
              .prepare(
                "select read_at from notification_reads where notification_id=? and user_id=?",
              )
              .get(notification.id, currentUser.id)?.read_at || null,
        }));
      if (role === "pilot") {
        state.timeoff = state.timeoff.filter(
          (x) => x.pilot_id === currentUser.pilot_id,
        );
        state.flight_records = state.flight_records.filter(
          (x) => x.pilot_id === currentUser.pilot_id,
        );
        state.pilots = state.pilots.map((p) => ({
          id: p.id,
          name: p.name,
          home: p.home,
          status: p.status,
        }));
        for (const restricted of [
          "maintenance",
          "engines",
          "engine_components",
          "engine_component_history",
          "squawks",
          "documents",
          "audit_logs",
        ])
          delete state[restricted];
      }
      state.current_user = publicUser(currentUser);
      if (role === "administrator")
        state.users = db
          .prepare("select * from users order by name")
          .all()
          .map(publicUser);
      return json(res, 200, state);
    }
    if (u.pathname === "/api/reports/weekly" && req.method === "GET") {
      if (!reportRoles.has(role))
        return json(res, 403, {
          error: `${role} is not authorized for this action`,
        });
      const requested = u.searchParams.get("start");
      const range = requested
        ? weekContaining(requested)
        : mostRecentCompleteWeek();
      return json(res, 200, weeklyPilotReport(range.start, range.end));
    }
    if (
      req.method === "GET" &&
      parts[3] === "image" &&
      !parts[4] &&
      (parts[1] === "documents" || parts[1] === "aircraft")
    )
      return sendStoredImage(res, parts[1], parts[2], role);
    const resource = parts[1];
    if (!tables.has(resource))
      return json(res, 404, { error: "Unknown resource" });
    if (req.method !== "GET" && !permissions[resource]?.includes(role))
      return json(res, 403, {
        error: `${role} is not authorized for this action`,
      });
    if (
      resource === "engine_components" &&
      req.method === "POST" &&
      parts[2] &&
      parts[3] === "replace"
    ) {
      const old = db
        .prepare("select * from engine_components where id=? and archived_at is null")
        .get(parts[2]);
      if (!old) return json(res, 404, { error: "Active component not found" });
      const d = await body(req);
      required(d, [
        "part_number",
        "serial_number",
        "max_cycles",
        "baseline_component_cycles",
        "baseline_engine_starts",
        "baseline_engine_flights",
        "source_reference",
        "installation_date",
        "removed_at",
        "removed_details",
      ]);
      if (!(Number(d.acf) > 0) || !(Number(d.fcf) > 0))
        throw Error("ACF and FCF must both be greater than zero");
      const id = randomUUID(), timestamp = now();
      db.exec("begin immediate");
      try {
        db.prepare(
          "update engine_components set removed_at=?,removed_details=?,archived_at=? where id=?",
        ).run(d.removed_at, d.removed_details, timestamp, old.id);
        db.prepare(
          `insert into engine_components(
            id,engine_id,description,part_number,serial_number,max_cycles,
            baseline_component_cycles,baseline_engine_starts,baseline_engine_flights,
            acf,fcf,warning_cycles,source_reference,source_verified,
            installation_date,maintenance_record,created_at
          ) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          id, old.engine_id, d.description || old.description, d.part_number,
          d.serial_number, Number(d.max_cycles), Number(d.baseline_component_cycles),
          Number(d.baseline_engine_starts), Number(d.baseline_engine_flights),
          Number(d.acf), Number(d.fcf), Number(d.warning_cycles || 250),
          d.source_reference, d.source_verified ? 1 : 0, d.installation_date,
          d.maintenance_record || "", timestamp,
        );
        audit("replace", "engine_component", old.id, old, { id, ...d }, role);
        db.exec("commit");
      } catch (error) {
        db.exec("rollback");
        throw error;
      }
      return json(res, 201, { id, engine_id: old.engine_id, ...d });
    }
    if (
      resource === "timeoff" &&
      req.method === "POST" &&
      !parts[2] &&
      role === "pilot"
    ) {
      const preview = await body(req);
      if (!currentUser.pilot_id)
        return json(res, 403, {
          error: "Your account needs a linked pilot profile",
        });
      preview.pilot_id = currentUser.pilot_id;
      req.parsedBody = preview;
    }
    if (
      resource === "timeoff" &&
      parts[2] &&
      role === "pilot" &&
      ["PUT", "PATCH", "DELETE"].includes(req.method)
    ) {
      const owned = db
        .prepare("select pilot_id from timeoff where id=?")
        .get(parts[2]);
      if (!owned || owned.pilot_id !== currentUser.pilot_id)
        return json(res, 403, {
          error: "Pilots may only change their own time-off requests",
        });
    }
    if (resource === "squawks" && req.method === "POST" && role !== "pilot")
      return json(res, 403, { error: "Only pilots may create squawks" });
    if (
      resource === "squawks" &&
      ["PUT", "PATCH", "DELETE"].includes(req.method) &&
      !["maintenance", "administrator"].includes(role)
    )
      return json(res, 403, {
        error: "Only maintenance may update or close squawks",
      });
    if (req.method === "POST" && resource === "timeoff" && parts[2]) {
      if (!["administrator", "chief_pilot"].includes(role))
        return json(res, 403, {
          error: "Only a chief pilot or administrator may review time off",
        });
      const data = await body(req),
        status = data.status;
      if (!["Approved", "Denied"].includes(status))
        throw Error("Invalid decision");
      const requestOwner = db
        .prepare("select pilot_id from timeoff where id=?")
        .get(parts[2]);
      db.prepare("update timeoff set status=? where id=?").run(
        status,
        parts[2],
      );
      audit(status.toLowerCase(), "timeoff", parts[2], null, { status }, role);
      notify(
        `Time off ${status.toLowerCase()}`,
        `Your request has been ${status.toLowerCase()}.`,
        { pilotIds: [requestOwner?.pilot_id] },
      );
      return json(res, 200, { ok: true });
    }
    if (
      resource === "maintenance" &&
      parts[2] &&
      parts[3] === "complete" &&
      req.method === "POST"
    ) {
      if (!["administrator", "maintenance"].includes(role))
        return json(res, 403, { error: "Maintenance access required" });
      const item = db
        .prepare("select * from maintenance where id=? and archived_at is null")
        .get(parts[2]);
      if (!item) return json(res, 404, { error: "Maintenance item not found" });
      const aircraft = db.prepare("select * from aircraft where id=?").get(item.aircraft_id);
      if (!aircraft) return json(res, 404, { error: "Aircraft not found" });
      const d = await body(req), completedAt = now(), remaining = maintenanceCounter(item, aircraft),
        hoursAt = item.due_hours == null
          ? Number(aircraft.ttsn ?? aircraft.time ?? 0)
          : Number(item.due_hours) - Number(remaining.hours),
        cyclesAt = item.due_cycles == null
          ? Number(aircraft.tcsn ?? aircraft.cycles ?? 0)
          : Number(item.due_cycles) - Number(remaining.cycles);
      db.exec("begin immediate");
      try {
        db.prepare(
          `insert into maintenance_history(
            id,maintenance_id,aircraft_id,item,component,completed_at,
            hours_at_completion,cycles_at_completion,notes,completed_by,created_at
          ) values(?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          randomUUID(), item.id, item.aircraft_id, item.item,
          item.component || "airframe", completedAt, hoursAt, cyclesAt,
          String(d.notes || ""), currentUser.id, completedAt,
        );
        const repeats = Number(item.interval_hours || 0) > 0 ||
          Number(item.interval_cycles || 0) > 0 ||
          Number(item.interval_days || 0) > 0 ||
          Number(item.interval_months || 0) > 0;
        if (repeats) {
          const dueHours = Number(item.interval_hours || 0) > 0
              ? hoursAt + Number(item.interval_hours)
              : item.due_hours,
            dueCycles = Number(item.interval_cycles || 0) > 0
              ? cyclesAt + Number(item.interval_cycles)
              : item.due_cycles;
          let dueDate = item.due_date;
          if (Number(item.interval_months || 0) > 0 || Number(item.interval_days || 0) > 0) {
            const nextDate = new Date(completedAt);
            if (Number(item.interval_months || 0) > 0)
              nextDate.setUTCMonth(nextDate.getUTCMonth() + Number(item.interval_months));
            if (Number(item.interval_days || 0) > 0)
              nextDate.setUTCDate(nextDate.getUTCDate() + Number(item.interval_days));
            dueDate = nextDate.toISOString().slice(0, 10);
          }
          const dueParts = [
            dueHours == null ? null : `${Number(dueHours).toFixed(1)} ${item.due_time_basis || "TTSN"}`,
            dueDate || null,
            dueCycles == null ? null : `${Number(dueCycles)} ${item.due_cycle_basis || "TCSN"}`,
          ].filter(Boolean);
          db.prepare(
            `update maintenance set due_hours=?,due_date=?,due_cycles=?,due=?,
             remaining_label=?,status='OK',completed_at=null where id=?`,
          ).run(
            dueHours, dueDate, dueCycles, dueParts.join(" or "),
            "Recalculated after completion", item.id,
          );
        } else {
          db.prepare(
            "update maintenance set completed_at=?,status='Completed' where id=?",
          ).run(completedAt, item.id);
        }
        audit("complete", "maintenance", item.id, item, { completed_at: completedAt }, role);
        db.exec("commit");
      } catch (error) {
        db.exec("rollback");
        throw error;
      }
      notify(
        `Maintenance completed · ${aircraft.tail}`,
        `${item.item} was marked complete.`,
        { roles: ["maintenance", "administrator"] },
      );
      checkMaintenanceAlerts(item.aircraft_id);
      return json(res, 200, { ok: true, completed_at: completedAt });
    }
    if (req.method === "POST" && resource === "flight_records") {
      const d = await body(req);
      if (role === "pilot") {
        if (!currentUser.pilot_id)
          return json(res, 403, {
            error: "Your account needs a linked pilot profile",
          });
        d.pilot_id = currentUser.pilot_id;
      }
      required(d, [
        "aircraft_id",
        "pilot_id",
        "dz",
        "flight_date",
        "start_time",
        "end_time",
        "loads",
      ]);
      if (+d.end_time < +d.start_time)
        throw Error("Ending time must be greater than starting time");
      const duplicate = db
        .prepare(
          `select id from flight_records where archived_at is null and aircraft_id=?
           and pilot_id=? and flight_date=? and start_time=? and end_time=? and loads=?`,
        )
        .get(
          d.aircraft_id,
          d.pilot_id,
          d.flight_date,
          Number(d.start_time),
          Number(d.end_time),
          Number(d.loads),
        );
      if (duplicate)
        throw Error("This flight entry already exists and was not added again");
      const ac = db
        .prepare("select * from aircraft where id=?")
        .get(d.aircraft_id);
      if (!ac) throw Error("Aircraft not found");
      const id = randomUUID(),
        total = +(+d.end_time - +d.start_time).toFixed(1),
        tc =
          d.end_cycles == null ? null : +d.end_cycles - (+d.start_cycles || 0);
      db.exec("begin immediate");
      try {
        const currentAircraft = db
          .prepare("select * from aircraft where id=? and archived_at is null")
          .get(d.aircraft_id);
        if (!currentAircraft) throw Error("Aircraft not found");
        const currentHobbs = Number(
          currentAircraft.hobbs ?? currentAircraft.time ?? 0,
        );
        const currentCycles = Number(
          currentAircraft.tcsn ?? currentAircraft.cycles ?? 0,
        );
        if (
          Math.abs(Number(d.start_time) - currentHobbs) > 0.001 ||
          (d.start_cycles != null &&
            Number(d.start_cycles) !== currentCycles)
        )
          throw Error(
            "This aircraft was updated by another pilot. Close and reopen this entry to use the latest Hobbs, cycles, and location.",
          );
        db.prepare(
          `insert into flight_records(
            id,aircraft_id,pilot_id,dz,flight_date,start_time,end_time,total_time,
            start_cycles,end_cycles,total_cycles,loads,fuel,oil,notes,created_at
          ) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(
          id,
          d.aircraft_id,
          d.pilot_id,
          d.dz,
          d.flight_date,
          +d.start_time,
          +d.end_time,
          total,
          d.start_cycles || null,
          d.end_cycles || null,
          tc,
          +d.loads,
          d.fuel || null,
          d.oil || null,
          d.notes || "",
          now(),
        );
        replaceEngineOperations(id, d.aircraft_id, Number(d.loads), Number(tc || 0));
        db.prepare(
          `update aircraft set dz=?,time=?,hobbs=?,cycles=coalesce(?,cycles),
           ttsn=coalesce(ttsn,time)+?,tcsn=coalesce(tcsn,cycles)+?,
           engine_ttsn=case when engine_ttsn is null then null else engine_ttsn+? end,
           engine_ttsoh=case when engine_ttsoh is null then null else engine_ttsoh+? end,
           engine_tcsn=case when engine_tcsn is null then null else engine_tcsn+? end,
           engine_tcsoh=case when engine_tcsoh is null then null else engine_tcsoh+? end
           where id=?`,
        ).run(
          d.dz, +d.end_time, +d.end_time, d.end_cycles ?? null,
          total, tc || 0,
          total, total, tc || 0, tc || 0,
          d.aircraft_id,
        );
        if (d.squawk_description) {
          const squawkId = randomUUID();
          db.prepare(
            "insert into squawks(id,aircraft_id,pilot_id,dz,description,severity,status,aircraft_time,created_at) values(?,?,?,?,?,?,?,?,?)",
          ).run(
            squawkId,
            d.aircraft_id,
            d.pilot_id,
            d.dz,
            d.squawk_description,
            "Information",
            "Open",
            +d.end_time,
            now(),
          );
          audit(
            "create",
            "squawk",
            squawkId,
            null,
            { description: d.squawk_description, severity: "Information" },
            role,
          );
          notify("New aircraft squawk", `${ac.tail}: ${d.squawk_description}`, {
            roles: ["maintenance", "administrator"],
          });
        }
        audit("create", "flight_record", id, null, d, role);
        notify(
          "Daily record submitted",
          `${ac.tail}: ${d.loads} loads, ${total} hours`,
          { pilotIds: [d.pilot_id] },
        );
        db.exec("commit");
      } catch (e) {
        db.exec("rollback");
        throw e;
      }
      checkMaintenanceAlerts(d.aircraft_id);
      return json(res, 201, { id, total_time: total });
    }
    if (
      (req.method === "PUT" || req.method === "PATCH") &&
      resource === "flight_records" &&
      parts[2]
    ) {
      const old = db
        .prepare("select * from flight_records where id=?")
        .get(parts[2]);
      if (!old) return json(res, 404, { error: "Record not found" });
      const userId = currentUser.pilot_id;
      if (role === "pilot" && old.pilot_id !== userId)
        return json(res, 403, {
          error: "Pilots may only edit their own records",
        });
      const d = await body(req);
      const aircraftId = String(d.aircraft_id || old.aircraft_id);
      const aircraft = db
        .prepare("select * from aircraft where id=? and archived_at is null")
        .get(aircraftId);
      if (!aircraft) throw Error("Aircraft not found");
      const startTime = Number(d.start_time ?? old.start_time);
      const endTime = Number(d.end_time ?? old.end_time);
      const startCycles = Number(d.start_cycles ?? old.start_cycles ?? 0);
      const endCycles = Number(d.end_cycles ?? old.end_cycles ?? startCycles);
      const loads = Number(d.loads ?? old.loads);
      const flightDate = String(d.flight_date ?? old.flight_date);
      const dropZone = String(d.dz ?? old.dz ?? aircraft.dz);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(flightDate))
        throw Error("A valid operating date is required");
      if (!Number.isFinite(endTime) || endTime < startTime)
        throw Error("Ending time must be greater than starting time");
      if (!Number.isFinite(endCycles) || endCycles < startCycles)
        throw Error("Ending cycles cannot be less than starting cycles");
      if (!Number.isInteger(loads) || loads < 0)
        throw Error("Loads must be a whole number of zero or more");
      const totalTime = +(endTime - startTime).toFixed(1);
      const totalCycles = endCycles - startCycles;
      const updated = {
        ...old,
        aircraft_id: aircraftId,
        dz: dropZone,
        flight_date: flightDate,
        start_time: startTime,
        end_time: endTime,
        total_time: totalTime,
        start_cycles: startCycles,
        end_cycles: endCycles,
        total_cycles: totalCycles,
        loads,
        notes: d.notes ?? old.notes ?? "",
      };
      db.exec("begin immediate");
      try {
        db.prepare(
          "update flight_records set aircraft_id=?,dz=?,flight_date=?,start_time=?,end_time=?,total_time=?,start_cycles=?,end_cycles=?,total_cycles=?,loads=?,notes=? where id=?",
        ).run(
          aircraftId,
          dropZone,
          flightDate,
          startTime,
          endTime,
          totalTime,
          startCycles,
          endCycles,
          totalCycles,
          loads,
          updated.notes,
          old.id,
        );
        replaceEngineOperations(old.id, aircraftId, loads, totalCycles);
        if (aircraftId === old.aircraft_id) {
          updateAircraftTotals(
            old.aircraft_id,
            +(totalTime - Number(old.total_time)).toFixed(1),
            totalCycles - Number(old.total_cycles || 0),
          );
        } else {
          updateAircraftTotals(
            old.aircraft_id,
            -Number(old.total_time),
            -Number(old.total_cycles || 0),
          );
          updateAircraftTotals(aircraftId, totalTime, totalCycles);
        }
        db.prepare("insert into flight_revisions values(?,?,?,?,?,?)").run(
          randomUUID(),
          old.id,
          JSON.stringify(old),
          JSON.stringify(updated),
          d.reason || "Daily operations entry corrected",
          now(),
        );
        if (d.squawk_description) {
          const squawkId = randomUUID();
          db.prepare(
            "insert into squawks(id,aircraft_id,pilot_id,dz,description,severity,status,aircraft_time,created_at) values(?,?,?,?,?,?,?,?,?)",
          ).run(
            squawkId,
            aircraftId,
            old.pilot_id,
            aircraft.dz,
            d.squawk_description,
            "Information",
            "Open",
            endTime,
            now(),
          );
          audit(
            "create",
            "squawk",
            squawkId,
            null,
            { description: d.squawk_description, severity: "Information" },
            role,
          );
          const ac = db
            .prepare("select tail from aircraft where id=?")
            .get(aircraftId);
          notify(
            "New information squawk",
            `${ac?.tail || "Aircraft"}: ${d.squawk_description}`,
            { roles: ["maintenance", "administrator"] },
          );
        }
        audit("update", "flight_record", old.id, old, updated, role);
        notify("Daily record updated", `${loads} loads, ${totalTime} hours`, {
          pilotIds: [old.pilot_id],
        });
        db.exec("commit");
      } catch (e) {
        db.exec("rollback");
        throw e;
      }
      checkMaintenanceAlerts(aircraftId);
      if (aircraftId !== old.aircraft_id) checkMaintenanceAlerts(old.aircraft_id);
      return json(res, 200, updated);
    }
    if (req.method === "DELETE" && resource === "flight_records" && parts[2]) {
      const old = db
        .prepare("select * from flight_records where id=? and archived_at is null")
        .get(parts[2]);
      if (!old) return json(res, 404, { error: "Flight record not found" });
      if (role === "pilot" && old.pilot_id !== currentUser.pilot_id)
        return json(res, 403, { error: "Pilots may only delete their own records" });
      const aircraft = db
        .prepare("select * from aircraft where id=?")
        .get(old.aircraft_id);
      db.exec("begin immediate");
      try {
        const timeDelta = -Number(old.total_time || 0),
          cycleDelta = -Number(old.total_cycles || 0),
          currentHobbs = Number(aircraft?.hobbs ?? aircraft?.time ?? 0),
          recordEnd = Number(old.end_time || 0);
        if (Math.abs(currentHobbs - recordEnd) < 0.001)
          updateAircraftTotals(old.aircraft_id, timeDelta, cycleDelta);
        else
          updateAircraftCumulativeTotals(old.aircraft_id, timeDelta, cycleDelta);
        db.prepare("update flight_records set archived_at=? where id=?").run(now(), old.id);
        audit("archive", "flight_record", old.id, old, null, role);
        notify("Daily record deleted", `${aircraft?.tail || "Aircraft"}: ${old.flight_date}`, {
          pilotIds: [old.pilot_id],
        });
        db.exec("commit");
      } catch (e) {
        db.exec("rollback");
        throw e;
      }
      checkMaintenanceAlerts(old.aircraft_id);
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST") {
      const d = await body(req);
      if (resource === "schedules" && role === "maintenance" && d.kind !== "maintenance")
        return json(res, 403, { error: "Maintenance may only schedule aircraft maintenance" });
      if (role === "pilot" && resource === "squawks") {
        if (!currentUser.pilot_id)
          return json(res, 403, {
            error: "Your account needs a linked pilot profile",
          });
        d.pilot_id = currentUser.pilot_id;
      }
      if (resource === "documents")
        d.uploaded_by = currentUser.pilot_id || currentUser.id;
      if (resource === "squawks") {
        d.created_at = d.created_at || now();
        d.status = d.status || "Open";
      }
      if (resource === "engines") {
        d.created_at = d.created_at || now();
        d.status = d.status || "Active";
        d.cycle_basis = "actual_cycles";
        d.baseline_starts = Number(d.baseline_starts || 0);
        d.baseline_flights = Number(d.baseline_flights || 0);
        d.baseline_ttsoh = Number(d.baseline_ttsoh || 0);
        d.baseline_tcsoh = Number(d.baseline_tcsoh || 0);
      }
      if (resource === "engine_components") {
        d.created_at = d.created_at || now();
        d.source_verified = d.source_verified ? 1 : 0;
        if (!(Number(d.acf) > 0) || !(Number(d.fcf) > 0))
          throw Error("ACF and FCF must both be greater than zero");
      }
      validate(resource, d);
      if (resource === "schedules") validateSchedule(d);
      const id = randomUUID(),
        cols = Object.keys(d),
        vals = Object.values(d);
      db.prepare(
        `insert into ${resource}(id,${cols.join(",")}) values(?${",?".repeat(cols.length)})`,
      ).run(id, ...vals);
      audit("create", resource, id, null, d, role);
      notify(
        `${singular(resource)} created`,
        `${singular(resource)} record was created.`,
        resource === "squawks"
          ? { roles: ["maintenance", "administrator"] }
          : ["timeoff", "schedules"].includes(resource) && d.pilot_id
            ? { pilotIds: [d.pilot_id] }
            : { userIds: [currentUser.id] },
      );
      if (["maintenance", "aircraft"].includes(resource))
        checkMaintenanceAlerts(d.aircraft_id || id);
      return json(res, 201, { id, ...d });
    }
    if ((req.method === "PUT" || req.method === "PATCH") && parts[2]) {
      const old = db
        .prepare(`select * from ${resource} where id=?`)
        .get(parts[2]);
      if (!old) return json(res, 404, { error: "Record not found" });
      const d = await body(req);
      if (resource === "engine_components") {
        if (Object.hasOwn(d, "source_verified"))
          d.source_verified = d.source_verified ? 1 : 0;
        const merged = { ...old, ...d };
        validate(resource, merged);
        if (!(Number(merged.acf) > 0) || !(Number(merged.fcf) > 0))
          throw Error("ACF and FCF must both be greater than zero");
      }
      if (resource === "engines") validate(resource, { ...old, ...d });
      const cols = Object.keys(d);
      if (resource === "schedules" && role === "maintenance" &&
          (old.kind !== "maintenance" || (d.kind && d.kind !== "maintenance")))
        return json(res, 403, { error: "Maintenance may only edit aircraft maintenance" });
      if (resource === "schedules")
        validateSchedule({ ...old, ...d }, parts[2]);
      db.prepare(
        `update ${resource} set ${cols.map((x) => `${x}=?`).join(",")} where id=?`,
      ).run(...Object.values(d), parts[2]);
      audit("update", resource, parts[2], old, d, role);
      notify(
        `${singular(resource)} updated`,
        `${singular(resource)} record was updated.`,
        resource === "squawks"
          ? { pilotIds: [old.pilot_id], userIds: [currentUser.id] }
          : resource === "schedules" && (d.pilot_id || old.pilot_id)
            ? { pilotIds: [d.pilot_id || old.pilot_id] }
            : { userIds: [currentUser.id] },
      );
      if (["maintenance", "aircraft"].includes(resource))
        checkMaintenanceAlerts(
          resource === "maintenance" ? old.aircraft_id : old.id,
        );
      return json(res, 200, { ...old, ...d });
    }
    if (req.method === "DELETE" && parts[2]) {
      const old = db
        .prepare(`select * from ${resource} where id=?`)
        .get(parts[2]);
      if (!old) return json(res, 404, { error: "Record not found" });
      if (resource === "schedules" && role === "maintenance" && old.kind !== "maintenance")
        return json(res, 403, { error: "Maintenance may only remove aircraft maintenance" });
      if (!Object.hasOwn(old, "archived_at"))
        return json(res, 405, { error: "This record cannot be archived" });
      db.prepare(`update ${resource} set archived_at=? where id=?`).run(
        now(),
        parts[2],
      );
      audit("archive", resource, parts[2], old, null, role);
      return json(res, 200, { ok: true });
    }
    return json(res, 405, { error: "Method not allowed" });
  })().catch((e) => json(res, 400, { error: e.message || "Request failed" }));
}
function required(d, ks) {
  for (const k of ks)
    if (d[k] === undefined || d[k] === null || d[k] === "")
      throw Error(`${k.replaceAll("_", " ")} is required`);
}
function replaceEngineOperations(
  flightRecordId,
  aircraftId,
  loads,
  cycles,
) {
  const configured = db
    .prepare(
      "select id from engines where aircraft_id=? and status='Active' and archived_at is null order by position",
    )
    .all(aircraftId);
  const starts = Number(cycles), flights = Number(loads);
  if (!Number.isInteger(starts) || starts < 0)
    throw Error("Cycles must be a whole number of zero or more");
  if (!Number.isInteger(flights) || flights < 0)
    throw Error("Loads must be a whole number of zero or more");
  db.prepare("delete from flight_engine_operations where flight_record_id=?").run(
    flightRecordId,
  );
  const insert = db.prepare(
    "insert into flight_engine_operations(id,flight_record_id,engine_id,starts,flights,created_at) values(?,?,?,?,?,?)",
  );
  for (const engine of configured)
    insert.run(
      randomUUID(),
      flightRecordId,
      engine.id,
      starts,
      flights,
      now(),
    );
}
function updateAircraftTotals(id, timeDelta, cycleDelta) {
  db.prepare(
    `update aircraft set
      time=time+?,hobbs=coalesce(hobbs,time)+?,cycles=cycles+?,
      ttsn=coalesce(ttsn,time)+?,tcsn=coalesce(tcsn,cycles)+?,
      engine_ttsn=case when engine_ttsn is null then null else engine_ttsn+? end,
      engine_ttsoh=case when engine_ttsoh is null then null else engine_ttsoh+? end,
      engine_tcsn=case when engine_tcsn is null then null else engine_tcsn+? end,
      engine_tcsoh=case when engine_tcsoh is null then null else engine_tcsoh+? end
      where id=?`,
  ).run(
    timeDelta, timeDelta, cycleDelta, timeDelta, cycleDelta,
    timeDelta, timeDelta, cycleDelta, cycleDelta,
    id,
  );
}
function updateAircraftCumulativeTotals(id, timeDelta, cycleDelta) {
  db.prepare(
    `update aircraft set
      cycles=cycles+?,ttsn=coalesce(ttsn,time)+?,tcsn=coalesce(tcsn,cycles)+?,
      engine_ttsn=case when engine_ttsn is null then null else engine_ttsn+? end,
      engine_ttsoh=case when engine_ttsoh is null then null else engine_ttsoh+? end,
      engine_tcsn=case when engine_tcsn is null then null else engine_tcsn+? end,
      engine_tcsoh=case when engine_tcsoh is null then null else engine_tcsoh+? end
      where id=?`,
  ).run(
    cycleDelta, timeDelta, cycleDelta,
    timeDelta, timeDelta, cycleDelta, cycleDelta,
    id,
  );
}
function validate(r, d) {
  const req = {
    pilots: ["name", "email", "phone", "home"],
    aircraft: ["tail", "type", "dz", "status"],
    schedules: ["kind", "dz", "start_at", "end_at"],
    timeoff: ["pilot_id", "start_date", "end_date", "reason"],
    maintenance: [
      "aircraft_id",
      "item",
      "due",
      "remaining",
      "warning",
      "status",
    ],
    engines: [
      "aircraft_id",
      "position",
      "model",
      "serial_number",
      "baseline_ttsn",
      "baseline_csn",
      "baseline_ttsoh",
      "baseline_tcsoh",
      "baseline_starts",
      "baseline_flights",
      "tracking_start_date",
    ],
    engine_components: [
      "engine_id",
      "description",
      "part_number",
      "serial_number",
      "max_cycles",
      "baseline_component_cycles",
      "baseline_engine_starts",
      "baseline_engine_flights",
      "acf",
      "fcf",
      "warning_cycles",
      "source_reference",
      "installation_date",
    ],
    squawks: ["aircraft_id", "pilot_id", "dz", "description", "severity"],
    documents: [
      "folder",
      "file_name",
      "mime_type",
      "image_data",
      "uploaded_by",
      "created_at",
    ],
  }[r];
  if (req) required(d, req);
}
function validateSchedule(d, ignore) {
  if (!["pilot", "maintenance"].includes(d.kind))
    throw Error("Choose a valid schedule type");
  if (!d.aircraft_id) throw Error("Aircraft is required");
  if (d.kind === "pilot" && !d.pilot_id) throw Error("Pilot is required");
  if (d.kind === "maintenance" && d.pilot_id)
    throw Error("Maintenance cannot have a pilot assignment");
  if (d.end_at <= d.start_at) throw Error("End must be after start");
  if (d.aircraft_id) {
    const a = db
      .prepare("select status from aircraft where id=?")
      .get(d.aircraft_id);
    if (
      a &&
      d.kind !== "maintenance" &&
      ["Grounded", "Maintenance"].includes(a.status) &&
      !d.admin_override
    )
      throw Error(`${a.status} aircraft require an administrator override`);
  }
  const overlap = db
    .prepare(
      `select id from schedules where archived_at is null and status != 'Cancelled' and id != ? and (? < end_at and ? > start_at) and ((pilot_id is not null and pilot_id=?) or (aircraft_id is not null and aircraft_id=?))`,
    )
    .get(
      ignore || "",
      d.start_at,
      d.end_at,
      d.pilot_id || "",
      d.aircraft_id || "",
    );
  if (overlap)
    throw Error("Pilot or aircraft is already scheduled during this period");
  if (d.pilot_id) {
    const day = d.start_at.slice(0, 10),
      off = db
        .prepare(
          "select id from timeoff where pilot_id=? and status='Approved' and ? between start_date and end_date",
        )
        .get(d.pilot_id, day);
    if (off) throw Error("Pilot has approved time off");
  }
}
function singular(s) {
  return s.replace(/_/g, " ").replace(/s$/, "");
}
function notify(title, body, targets = {}) {
  const id = randomUUID();
  db.prepare("insert into notifications values(?,?,?,?,?)").run(
    id,
    title,
    body,
    null,
    now(),
  );
  const userIds = new Set(targets.userIds || []);
  for (const pilotId of targets.pilotIds || []) {
    for (const user of db
      .prepare("select id from users where pilot_id=? and active=1")
      .all(pilotId))
      userIds.add(user.id);
  }
  for (const role of targets.roles || []) {
    for (const user of db
      .prepare("select id from users where role=? and active=1")
      .all(role))
      userIds.add(user.id);
  }
  const add = db.prepare(
    "insert or ignore into notification_recipients values(?,?)",
  );
  for (const userId of userIds) if (userId) add.run(id, userId);
  sendPushNotifications(id, title, body, userIds);
  return id;
}
function sendPushNotifications(notificationId, title, body, userIds) {
  const subscriptions = [];
  for (const userId of userIds)
    subscriptions.push(
      ...db.prepare("select * from push_subscriptions where user_id=?").all(userId),
    );
  const payload = JSON.stringify({
    title,
    body,
    icon: "/icons/icon-192.png",
    badge: "/icons/badge-96.png",
    url: "/",
    notification_id: notificationId,
  });
  for (const subscription of subscriptions)
    void webpush
      .sendNotification(
        {
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        },
        payload,
      )
      .catch((error) => {
        if ([404, 410].includes(Number(error?.statusCode)))
          db.prepare("delete from push_subscriptions where endpoint=?").run(
            subscription.endpoint,
          );
        else console.error("Push notification failed", error?.message || error);
      });
}
function maintenanceCounter(item, aircraft) {
  const component = ["engine", "engine1", "engine2"].includes(item.component)
      ? item.component
      : "airframe",
    enginePrefix = component === "engine1"
      ? "engine1"
      : component === "engine2"
        ? "engine2"
        : "engine",
    timeBasis = ["hobbs", "ttsn", "engine_ttsn", "engine_ttsoh"].includes(
      item.due_time_basis,
    )
      ? item.due_time_basis
      : "ttsn",
    cycleBasis = ["tcsn", "engine_tcsn", "engine_tcsoh"].includes(
      item.due_cycle_basis,
    )
      ? item.due_cycle_basis
      : "tcsn",
    trackedTime = timeBasis === "hobbs"
      ? Number(aircraft?.hobbs ?? aircraft?.time ?? 0)
      : timeBasis === "engine_ttsn"
        ? Number(aircraft?.[`${enginePrefix}_ttsn`] ?? 0)
        : timeBasis === "engine_ttsoh"
          ? Number(
              aircraft?.[`${enginePrefix}_ttsoh`] ??
                aircraft?.[`${enginePrefix}_tsmoh`] ??
                0,
            )
          : Number(aircraft?.ttsn ?? aircraft?.time ?? 0),
    trackedCycles = cycleBasis === "engine_tcsn"
      ? Number(aircraft?.[`${enginePrefix}_tcsn`] ?? 0)
      : cycleBasis === "engine_tcsoh"
        ? Number(aircraft?.[`${enginePrefix}_tcsoh`] ?? 0)
        : Number(aircraft?.tcsn ?? aircraft?.cycles ?? 0),
    hours = item.due_hours == null ? null : Number(item.due_hours) - trackedTime,
    cycles = item.due_cycles == null ? null : Number(item.due_cycles) - trackedCycles,
    days = !item.due_date
      ? null
      : Math.ceil(
          (new Date(`${item.due_date}T23:59:59`).getTime() - Date.now()) /
            86400000,
        );
  return { hours, cycles, days, timeBasis, cycleBasis };
}
function maintenanceDimensionLevel(value, thresholds) {
  if (value <= 0) return { code: "overdue", label: "Overdue" };
  for (let index = thresholds.length - 1; index >= 0; index -= 1)
    if (value <= thresholds[index].value) return thresholds[index];
  return null;
}
export function checkMaintenanceAlerts(aircraftId = null) {
  const items = db
    .prepare(
      `select m.*,a.tail,a.hobbs,a.time,a.ttsn,a.tcsn,a.cycles,
       a.engine_ttsn,a.engine_ttsoh,a.engine_tcsn,a.engine_tcsoh,
       a.engine1_ttsn,a.engine1_tsmoh,a.engine1_tcsn,a.engine1_tcsoh,
       a.engine2_ttsn,a.engine2_tsmoh,a.engine2_tcsn,a.engine2_tcsoh
       from maintenance m join aircraft a on a.id=m.aircraft_id
       where m.archived_at is null and m.completed_at is null and (? is null or m.aircraft_id=?)`,
    )
    .all(aircraftId, aircraftId);
  let sent = 0;
  for (const item of items) {
    const remaining = maintenanceCounter(item, item), dimensions = [
      {
        key: "hours", label: "Hours", value: remaining.hours,
        due: item.due_hours, basis: String(item.due_time_basis || "TTSN").toUpperCase(),
        thresholds: [
          { value: 100, code: "100-hour", label: "100-Hour Alert" },
          { value: 50, code: "50-hour", label: "50-Hour Alert" },
          { value: 25, code: "25-hour", label: "25-Hour Alert" },
          { value: 10, code: "10-hour", label: "10-Hour Alert" },
        ],
        format: (value) => `${Math.abs(value).toFixed(1)} hours`,
      },
      {
        key: "calendar", label: "Calendar", value: remaining.days,
        due: item.due_date, basis: "calendar date",
        thresholds: [
          { value: 365, code: "1-year", label: "1-Year Alert" },
          { value: 183, code: "6-month", label: "6-Month Alert" },
          { value: 92, code: "3-month", label: "3-Month Alert" },
          { value: 31, code: "1-month", label: "1-Month Alert" },
        ],
        format: (value) => `${Math.abs(value)} days`,
      },
      {
        key: "cycles", label: "Cycles", value: remaining.cycles,
        due: item.due_cycles, basis: String(item.due_cycle_basis || "TCSN").toUpperCase(),
        thresholds: [
          { value: 100, code: "100-cycle", label: "100-Cycle Alert" },
          { value: 50, code: "50-cycle", label: "50-Cycle Alert" },
          { value: 25, code: "25-cycle", label: "25-Cycle Alert" },
          { value: 10, code: "10-cycle", label: "10-Cycle Alert" },
        ],
        format: (value) => `${Math.abs(value)} cycles`,
      },
    ];
    for (const dimension of dimensions) {
      if (dimension.value == null || dimension.due == null) continue;
      const level = maintenanceDimensionLevel(dimension.value, dimension.thresholds);
      if (!level) continue;
      const signature = JSON.stringify([
        dimension.key, dimension.due, ...dimension.thresholds.map((threshold) => threshold.value),
      ]), alertCode = `${dimension.key}:${level.code}`;
      const inserted = db.prepare(
        "insert or ignore into maintenance_alerts(maintenance_id,alert_level,due_signature,created_at) values(?,?,?,?)",
      ).run(item.id, alertCode, signature, now());
      if (!inserted.changes) continue;
      const amount = dimension.format(dimension.value),
        descriptor = level.code === "overdue" ? `${amount} overdue` : `${amount} remaining`;
      notify(
        `Maintenance ${dimension.label} ${level.label} · ${item.tail}`,
        `${item.item}: ${descriptor} (${dimension.basis} due ${dimension.due}).`,
        { roles: ["maintenance", "administrator"] },
      );
      sent += 1;
    }
  }
  return sent;
}
if (import.meta.url === `file://${process.argv[1]}`)
  createServer(handler).listen(3001, "127.0.0.1", () =>
    console.info("SDG API http://127.0.0.1:3001"),
  );
