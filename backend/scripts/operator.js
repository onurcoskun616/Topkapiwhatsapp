// Operatör yönetimi (sunucuda, container içinde çalıştırılır).
//
//   node scripts/operator.js liste
//   node scripts/operator.js ekle  <e-posta> "<Ad Soyad>" [admin|operator]
//   node scripts/operator.js sifre <e-posta>
//   node scripts/operator.js pasif <e-posta>
//   node scripts/operator.js aktif <e-posta>
//
// "ekle" ve "sifre" rastgele güçlü bir şifre üretir ve ekrana bir kez yazar.
// Şifre veritabanında yalnızca özet (scrypt) olarak saklanır.

import crypto from "crypto";
import { pool } from "../src/db.js";
import { hashPassword } from "../src/auth.js";

const [cmd, emailArg, nameArg, roleArg = "operator"] = process.argv.slice(2);
const email = (emailArg || "").trim().toLowerCase();

function newPassword() {
  // Karışmaya açık karakterler (0/O, 1/l/I) çıkarılmış 14 karakter
  const chars = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.randomBytes(14), (b) => chars[b % chars.length]).join("");
}

async function main() {
  if (cmd === "liste") {
    const { rows } = await pool.query(
      `SELECT email, name, role, active, (password_hash IS NOT NULL) AS sifre_var, last_login_at
       FROM operators ORDER BY name`
    );
    console.table(rows);
    return;
  }

  if (!email) throw new Error("E-posta gerekli. Kullanım için dosyanın başındaki açıklamaya bakın.");

  if (cmd === "ekle") {
    if (!nameArg) throw new Error('Ad Soyad gerekli: node scripts/operator.js ekle ali@okul.com "Ali Yılmaz"');
    if (!["admin", "operator"].includes(roleArg)) throw new Error("Rol admin veya operator olmalı.");
    const pw = newPassword();
    await pool.query(
      `INSERT INTO operators (email, name, role, password_hash, active)
       VALUES ($1, $2, $3, $4, true)
       ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name, role = EXCLUDED.role,
         password_hash = EXCLUDED.password_hash, active = true`,
      [email, nameArg, roleArg, hashPassword(pw)]
    );
    console.log(`Operatör hazır: ${email} (${roleArg})\nŞifre: ${pw}\nBu şifre bir daha gösterilmeyecek.`);
    return;
  }

  if (cmd === "sifre") {
    const pw = newPassword();
    const r = await pool.query(`UPDATE operators SET password_hash = $2, active = true WHERE lower(email) = $1`, [email, hashPassword(pw)]);
    if (!r.rowCount) throw new Error(`${email} bulunamadı.`);
    console.log(`Yeni şifre (${email}): ${pw}\nBu şifre bir daha gösterilmeyecek.`);
    return;
  }

  if (cmd === "pasif" || cmd === "aktif") {
    const r = await pool.query(`UPDATE operators SET active = $2 WHERE lower(email) = $1`, [email, cmd === "aktif"]);
    if (!r.rowCount) throw new Error(`${email} bulunamadı.`);
    console.log(`${email} → ${cmd}`);
    return;
  }

  throw new Error("Bilinmeyen komut. Kullanım: liste | ekle | sifre | pasif | aktif");
}

main()
  .catch((e) => { console.error("HATA:", e.message); process.exitCode = 1; })
  .finally(() => pool.end());
