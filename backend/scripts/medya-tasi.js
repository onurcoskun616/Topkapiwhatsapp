// Supabase Storage'daki medya dosyalarını sunucu diskine taşır ve
// veritabanındaki bağlantıları yeni adrese çevirir.
//
//   node scripts/medya-tasi.js          → önce ne yapılacağını listeler (değişiklik yok)
//   node scripts/medya-tasi.js --uygula → dosyaları indirir ve bağlantıları günceller
//
// Etkilenen alanlar: media.storage_url ve messages.media_url
// (yalnızca "/storage/v1/object/public/" içeren Supabase bağlantıları).
// Birden çok kez çalıştırılabilir; taşınmış kayıtlar atlanır.

import fs from "fs";
import path from "path";
import crypto from "crypto";
import { pool } from "../src/db.js";

const APPLY = process.argv.includes("--uygula");
const MEDIA_DIR = process.env.MEDIA_DIR || "/data/media";
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");
const SUPABASE_MARK = "/storage/v1/object/public/";

if (!PUBLIC_URL) { console.error("PUBLIC_URL tanımlı değil."); process.exit(1); }
fs.mkdirSync(MEDIA_DIR, { recursive: true });

const cache = new Map(); // eski URL → yeni URL (aynı dosya bir kez indirilsin)

async function migrateUrl(oldUrl) {
  if (cache.has(oldUrl)) return cache.get(oldUrl);
  const base = decodeURIComponent(oldUrl.split("/").pop().split("?")[0]);
  const ext = (base.includes(".") ? base.split(".").pop() : "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
  const fileName = `tasinan-${crypto.createHash("sha1").update(oldUrl).digest("hex").slice(0, 16)}${ext ? "." + ext : ""}`;
  const target = path.join(MEDIA_DIR, fileName);

  if (!fs.existsSync(target)) {
    const res = await fetch(oldUrl);
    if (!res.ok) throw new Error(`İndirilemedi (${res.status}): ${oldUrl}`);
    await fs.promises.writeFile(target, Buffer.from(await res.arrayBuffer()));
  }
  const newUrl = `${PUBLIC_URL}/medya/${fileName}`;
  cache.set(oldUrl, newUrl);
  return newUrl;
}

async function run(table, column) {
  const { rows } = await pool.query(
    `SELECT id, ${column} AS url FROM ${table} WHERE ${column} LIKE $1`, [`%${SUPABASE_MARK}%`]
  );
  console.log(`${table}.${column}: ${rows.length} kayıt`);
  let ok = 0, fail = 0;
  for (const r of rows) {
    if (!APPLY) { console.log("  ", r.url); continue; }
    try {
      const newUrl = await migrateUrl(r.url);
      await pool.query(`UPDATE ${table} SET ${column} = $2 WHERE id = $1`, [r.id, newUrl]);
      ok++;
    } catch (e) {
      fail++;
      console.error("   HATA:", e.message);
    }
  }
  if (APPLY) console.log(`   taşındı: ${ok}, hata: ${fail}`);
}

try {
  await run("media", "storage_url");
  await run("messages", "media_url");
  if (!APPLY) console.log("\nDeğişiklik yapılmadı. Uygulamak için: node scripts/medya-tasi.js --uygula");
} catch (e) {
  console.error("HATA:", e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
