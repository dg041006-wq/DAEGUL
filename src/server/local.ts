// 내 컴퓨터 운영 모드: PostgreSQL 설치 없이(내장 DB) 앱 + 워커(정기 보고·알림) + 외부 HTTPS 주소(Cloudflare 터널)를 한 번에 실행.
// 실행: start-stayscene.bat (Windows) / start-stayscene.command (Mac) 또는 `npm run local`
// 데이터: 홈 폴더의 STAYSCENE-data (DB, 비밀값, 백업). 이 폴더를 지우면 데이터가 사라집니다.
// 한계: 컴퓨터가 꺼지거나 잠들면 앱·보고도 멈춥니다. 계정 없는 임시 터널 주소는 재시작 때마다 바뀝니다.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";

const DATA = process.env.STAYSCENE_DATA_DIR || path.join(os.homedir(), "STAYSCENE-data");
const PG_PORT = Number(process.env.STAYSCENE_PG_PORT || 54329);
const PORT = Number(process.env.PORT || 3000);
fs.mkdirSync(path.join(DATA, "backups"), { recursive: true });

// 이 컴퓨터에만 저장되는 비밀값 (최초 실행 시 생성)
const cfgPath = path.join(DATA, "config.json");
const cfg: { sessionSecret: string; setupToken: string; dbPassword: string } = fs.existsSync(cfgPath)
  ? JSON.parse(fs.readFileSync(cfgPath, "utf8"))
  : { sessionSecret: crypto.randomBytes(32).toString("hex"), setupToken: crypto.randomBytes(9).toString("base64url"), dbPassword: crypto.randomBytes(16).toString("hex") };
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });

const log = (...a: unknown[]) => console.log("[STAYSCENE]", ...a);

async function startDb() {
  const dbDir = path.join(DATA, "db");
  const fresh = !fs.existsSync(path.join(dbDir, "PG_VERSION"));
  const db = new EmbeddedPostgres({
    databaseDir: dbDir,
    port: PG_PORT,
    user: "stayscene",
    password: cfg.dbPassword,
    persistent: true,
    createPostgresUser: typeof process.getuid === "function" && process.getuid() === 0,
    postgresFlags: ["-c", "listen_addresses=localhost"],
    onLog: () => {},
  });
  if (fresh) {
    log("처음 실행: 내장 데이터베이스를 만드는 중…");
    await db.initialise();
  }
  await db.start();
  if (fresh) await db.createDatabase("stayscene");
  return db;
}

const dbUrl = () => `postgres://stayscene:${cfg.dbPassword}@localhost:${PG_PORT}/stayscene`;

/** 백업: 모든 테이블을 JSON으로 저장(하루 1회, 14일 보관). 복원은 --restore <폴더> */
async function backup() {
  const day = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
  const dir = path.join(DATA, "backups", day);
  if (fs.existsSync(path.join(dir, "_done"))) return;
  fs.mkdirSync(dir, { recursive: true });
  const c = new pg.Client({ connectionString: dbUrl() });
  await c.connect();
  try {
    const tables = (await c.query(`SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`)).rows.map((r) => r.tablename as string);
    for (const t of tables) {
      const rows = await c.query(`SELECT COALESCE(json_agg(x), '[]'::json) AS j FROM ${pg.escapeIdentifier(t)} x`);
      fs.writeFileSync(path.join(dir, `${t}.json`), JSON.stringify(rows.rows[0].j));
    }
    fs.writeFileSync(path.join(dir, "_done"), new Date().toISOString());
    log(`백업 완료: ${dir}`);
  } finally {
    await c.end();
  }
  const all = fs.readdirSync(path.join(DATA, "backups")).sort();
  for (const old of all.slice(0, Math.max(0, all.length - 14))) fs.rmSync(path.join(DATA, "backups", old), { recursive: true, force: true });
}

async function restore(dir: string) {
  const c = new pg.Client({ connectionString: dbUrl() });
  await c.connect();
  try {
    await c.query("BEGIN");
    await c.query("SET session_replication_role = replica"); // 외래키·트리거 순서 무시
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "schema_migrations.json");
    const tables = files.map((f) => f.slice(0, -5));
    await c.query(`TRUNCATE ${tables.map((t) => pg.escapeIdentifier(t)).join(", ")} CASCADE`);
    for (const t of tables) {
      const data = fs.readFileSync(path.join(dir, `${t}.json`), "utf8");
      await c.query(`INSERT INTO ${pg.escapeIdentifier(t)} SELECT * FROM json_populate_recordset(NULL::${pg.escapeIdentifier(t)}, $1::json)`, [data]);
    }
    // 일련번호 맞추기
    for (const t of ["audit_logs", "jobs"]) if (tables.includes(t)) await c.query(`SELECT setval(pg_get_serial_sequence('${t}','id'), GREATEST((SELECT COALESCE(max(id),0) FROM ${t}),1))`);
    await c.query("COMMIT");
    log(`복원 완료: ${dir}`);
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    await c.end();
  }
}

async function startTunnel(): Promise<{ url: string | null; stop: () => void }> {
  if (process.env.STAYSCENE_NO_TUNNEL === "true") return { url: null, stop: () => {} };
  try {
    const cf = await import("cloudflared");
    if (!fs.existsSync(cf.bin)) {
      log("외부 접속 도구(cloudflared) 설치 중…");
      await cf.install(cf.bin);
    }
    // 고정 주소: Cloudflare 계정의 터널 토큰이 있으면 사용
    const t = process.env.CLOUDFLARE_TUNNEL_TOKEN ? cf.Tunnel.withToken(process.env.CLOUDFLARE_TUNNEL_TOKEN) : cf.Tunnel.quick(`http://localhost:${PORT}`);
    // 주소 발급만으로는 부족: 터널 연결(connected)까지 확인된 경우에만 주소를 안내한다
    let issued: string | null = process.env.STAYSCENE_PUBLIC_URL ?? null;
    const url = await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        if (issued) log(`외부 주소(${issued})는 발급됐지만 Cloudflare에 연결되지 않았습니다. 인터넷/방화벽을 확인하세요. 같은 와이파이 주소로는 접속할 수 있습니다.`);
        resolve(null);
      }, 60_000);
      t.on("url", (u) => {
        issued = u;
      });
      t.once("connected", () => {
        clearTimeout(timer);
        setTimeout(() => resolve(issued), 1500);
      });
      t.once("error", () => {
        clearTimeout(timer);
        resolve(null);
      });
      t.once("exit", () => {
        clearTimeout(timer);
        resolve(null);
      });
    });
    return { url, stop: () => t.stop() };
  } catch (e: any) {
    log("외부 주소를 만들지 못했습니다:", e?.message ?? e);
    return { url: null, stop: () => {} };
  }
}

function lanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i): i is os.NetworkInterfaceInfo => !!i && i.family === "IPv4" && !i.internal)
    .map((i) => `http://${i.address}:${PORT}`);
}

async function main() {
  const db = await startDb();
  if (process.argv[2] === "--restore") {
    process.env.DATABASE_URL = dbUrl();
    const { migrate } = await import("./db/migrate.js");
    await migrate(false);
    const { pool } = await import("./db/pool.js");
    await pool.end();
    await restore(path.resolve(process.argv[3]));
    await db.stop();
    process.exit(0);
  }
  const tunnel = await startTunnel();
  process.env.NODE_ENV = "production";
  process.env.DATABASE_URL = dbUrl();
  process.env.SESSION_SECRET = cfg.sessionSecret;
  process.env.SETUP_TOKEN = cfg.setupToken;
  process.env.RUN_WORKER_IN_PROCESS = "true";
  process.env.PORT = String(PORT);
  process.env.APP_BASE_URL = tunnel.url ?? `http://localhost:${PORT}`;
  await import("./index.js");

  const urlFile = path.join(DATA, "접속주소.txt");
  const lines = [
    "",
    "==============================================================",
    " STAYSCENE OFFICE 실행 중 — 이 창을 닫으면 앱이 멈춥니다",
    "==============================================================",
    tunnel.url ? ` 외부 접속 주소(휴대폰·PC): ${tunnel.url}` : " 외부 주소 없음 — 같은 와이파이 안에서만 접속 가능",
    ` 이 컴퓨터: http://localhost:${PORT}`,
    ...lanAddresses().map((u) => ` 같은 와이파이: ${u}`),
    "",
    ` 최초 대표 계정 설정 토큰: ${cfg.setupToken}`,
    "   (첫 접속 화면에 입력. 대표 계정을 만든 뒤에는 쓰이지 않습니다)",
    ` 데이터·백업 폴더: ${DATA}`,
    tunnel.url && !process.env.CLOUDFLARE_TUNNEL_TOKEN ? " ※ 임시 주소는 다시 실행할 때마다 바뀝니다 (접속주소.txt 확인)" : "",
    "==============================================================",
    "",
  ];
  console.log(lines.join("\n"));
  fs.writeFileSync(urlFile, lines.join(os.EOL), "utf8");

  await backup().catch((e) => log("백업 실패:", e?.message));
  setInterval(() => backup().catch((e) => log("백업 실패:", e?.message)), 3600_000);

  const shutdown = async () => {
    log("종료 중…");
    tunnel.stop();
    const { pool } = await import("./db/pool.js");
    await pool.end().catch(() => {});
    await db.stop().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error("[STAYSCENE] 시작 실패:", e?.message ?? e);
  process.exit(1);
});
