// Instagram ve Facebook gönderilerine gelen yorumlar.
//
// Akış: yorum webhook'la gelir → AI türünü belirler ve iki yanıt hazırlar:
//   - herkese açık kısa yanıt (yorumun altına)
//   - özel yanıt (yorumu yazana DM — Meta "private reply"; sonrası normal DM
//     görüşmesi olarak panele ve CRM akışına girer)
// Ayara göre soru/ilgi yorumları otomatik yanıtlanır ya da onaya bekletilir.
// Şikâyet ve olumsuz yorumlar ASLA otomatik yanıtlanmaz; panelde insana bekler.
// Spam/alakasız yorumlar yoksayılır.

import { pool } from "./db.js";
import { yorumDegerlendir } from "./openai.js";
import { sayfaIstekAc } from "./sosyal.js";

export const YORUM_VARSAYILAN = {
  aktif: true,            // yorumları değerlendir ve panelde listele
  otomatik_yanit: false,  // soru/ilgi/övgü yorumlarını onaysız yanıtla
  ozel_mesaj: true,       // soru/ilgi yorumlarında yazana DM'den de ulaş
};

export async function yorumTablolariniHazirla() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS yorumlar (
      id bigserial PRIMARY KEY,
      kanal text NOT NULL,                 -- instagram | facebook
      yorum_id text NOT NULL UNIQUE,
      gonderi_id text,
      ust_yorum_id text,
      yazan_id text,
      yazan_ad text,
      metin text NOT NULL DEFAULT '',
      tur text,                            -- soru | ilgi | ovgu | sikayet | olumsuz | spam | diger
      durum text NOT NULL DEFAULT 'yeni',  -- yeni | bekliyor | yanitlandi | yoksayildi | hata
      herkese_yanit text,
      ozel_yanit text,
      herkese_yanit_id text,
      ozel_gonderildi boolean NOT NULL DEFAULT false,
      yanitlayan text,
      hata text,
      created_at timestamptz NOT NULL DEFAULT now(),
      yanit_tarihi timestamptz
    );
    CREATE INDEX IF NOT EXISTS idx_yorumlar_durum ON yorumlar (durum, created_at DESC);
  `);
}

export async function yorumAyarGetir() {
  const { rows } = await pool.query(
    `SELECT deger, guncelleyen, guncelleme_tarihi FROM ayarlar WHERE anahtar = 'yorum'`
  );
  return {
    ...YORUM_VARSAYILAN,
    ...(rows[0]?.deger || {}),
    _guncelleyen: rows[0]?.guncelleyen || null,
    _guncelleme_tarihi: rows[0]?.guncelleme_tarihi || null,
  };
}

export async function yorumAyarKaydet(girdi, kim) {
  const ayar = {
    aktif: Boolean(girdi.aktif),
    otomatik_yanit: Boolean(girdi.otomatik_yanit),
    ozel_mesaj: Boolean(girdi.ozel_mesaj),
  };
  await pool.query(
    `INSERT INTO ayarlar (anahtar, deger, guncelleyen, guncelleme_tarihi) VALUES ('yorum', $1, $2, now())
     ON CONFLICT (anahtar) DO UPDATE SET deger = EXCLUDED.deger, guncelleyen = EXCLUDED.guncelleyen,
       guncelleme_tarihi = now()`,
    [ayar, kim]
  );
  return yorumAyarGetir();
}

// ---- Webhook ayrıştırma ----
export function parseYorumlar(body) {
  const benim = new Set(
    [process.env.FACEBOOK_SAYFA_ID, process.env.INSTAGRAM_HESAP_ID].filter(Boolean).map(String)
  );
  const sonuc = [];
  for (const entry of body?.entry || []) {
    for (const ch of entry.changes || []) {
      const v = ch.value || {};
      if (body.object === "instagram" && ch.field === "comments") {
        if (!v.id || benim.has(String(v.from?.id))) continue;
        sonuc.push({
          kanal: "instagram", yorum_id: v.id, gonderi_id: v.media?.id || null, ust_yorum_id: v.parent_id || null,
          yazan_id: v.from?.id || null, yazan_ad: v.from?.username ? `@${v.from.username}` : null, metin: v.text || "",
        });
      }
      if (body.object === "page" && ch.field === "feed" && v.item === "comment" && v.verb === "add") {
        if (!v.comment_id || benim.has(String(v.from?.id))) continue;
        sonuc.push({
          kanal: "facebook", yorum_id: v.comment_id, gonderi_id: v.post_id || null,
          ust_yorum_id: v.parent_id && v.parent_id !== v.post_id ? v.parent_id : null,
          yazan_id: v.from?.id || null, yazan_ad: v.from?.name || null, metin: v.message || "",
        });
      }
    }
  }
  return sonuc;
}

const OTOMATIK_TURLER = new Set(["soru", "ilgi", "ovgu"]);
const OZEL_TURLER = new Set(["soru", "ilgi"]);

export async function yorumuIsle(y) {
  const ayar = await yorumAyarGetir();
  if (!ayar.aktif) return;
  const { rows } = await pool.query(
    `INSERT INTO yorumlar (kanal, yorum_id, gonderi_id, ust_yorum_id, yazan_id, yazan_ad, metin)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (yorum_id) DO NOTHING RETURNING id`,
    [y.kanal, y.yorum_id, y.gonderi_id, y.ust_yorum_id, y.yazan_id, y.yazan_ad, y.metin]
  );
  if (!rows[0]) return; // Meta tekrar gönderdi
  const id = rows[0].id;

  let d;
  try {
    d = await yorumDegerlendir(y.metin, y.kanal);
  } catch (e) {
    await pool.query(`UPDATE yorumlar SET durum='bekliyor', hata=$2 WHERE id=$1`, [id, `AI değerlendirme: ${e.message}`]);
    return;
  }
  const tur = d.tur || "diger";
  const ozel = ayar.ozel_mesaj && OZEL_TURLER.has(tur) ? (d.ozel_yanit || null) : null;
  if (tur === "spam") {
    await pool.query(`UPDATE yorumlar SET tur=$2, durum='yoksayildi' WHERE id=$1`, [id, tur]);
    return;
  }
  await pool.query(
    `UPDATE yorumlar SET tur=$2, herkese_yanit=$3, ozel_yanit=$4, durum='bekliyor' WHERE id=$1`,
    [id, tur, d.herkese_yanit || null, ozel]
  );
  if (ayar.otomatik_yanit && OTOMATIK_TURLER.has(tur) && d.herkese_yanit) {
    await yorumYanitla(id, { herkese: d.herkese_yanit, ozel }, "AI").catch(() => {});
  }
}

// Yanıtı Meta'ya gönderir. Herkese açık ve/veya özel yanıt; biri boş olabilir.
export async function yorumYanitla(id, { herkese, ozel }, kim) {
  const { rows } = await pool.query(`SELECT * FROM yorumlar WHERE id=$1`, [id]);
  const y = rows[0];
  if (!y) throw new Error("Yorum bulunamadı.");
  if (y.durum === "yanitlandi") throw new Error("Bu yorum zaten yanıtlandı.");
  herkese = (herkese || "").trim();
  ozel = (ozel || "").trim();
  if (!herkese && !ozel) throw new Error("Gönderilecek yanıt yok.");
  try {
    let herkeseId = null;
    if (herkese) {
      const yol = y.kanal === "instagram" ? `/${y.yorum_id}/replies` : `/${y.yorum_id}/comments`;
      const r = await sayfaIstekAc(yol, { method: "POST", body: { message: herkese } });
      herkeseId = r.id || null;
    }
    let ozelOk = false;
    if (ozel && !y.ozel_gonderildi) {
      const hesap = y.kanal === "instagram" ? process.env.INSTAGRAM_HESAP_ID : process.env.FACEBOOK_SAYFA_ID;
      await sayfaIstekAc(`/${hesap}/messages`, {
        method: "POST",
        body: { recipient: { comment_id: y.yorum_id }, message: { text: ozel } },
      });
      ozelOk = true;
    }
    await pool.query(
      `UPDATE yorumlar SET durum='yanitlandi', herkese_yanit=$2, ozel_yanit=$3, herkese_yanit_id=$4,
              ozel_gonderildi = ozel_gonderildi OR $5, yanitlayan=$6, yanit_tarihi=now(), hata=NULL WHERE id=$1`,
      [id, herkese || null, ozel || null, herkeseId, ozelOk, kim]
    );
  } catch (e) {
    await pool.query(`UPDATE yorumlar SET durum='hata', hata=$2 WHERE id=$1`, [id, e.message.slice(0, 500)]);
    throw e;
  }
}

export async function yorumYoksay(id, kim) {
  await pool.query(`UPDATE yorumlar SET durum='yoksayildi', yanitlayan=$2 WHERE id=$1 AND durum <> 'yanitlandi'`, [id, kim]);
}

export async function yorumListesi({ durum } = {}) {
  const { rows } = await pool.query(
    `SELECT * FROM yorumlar ${durum ? "WHERE durum = $1" : ""} ORDER BY created_at DESC LIMIT 200`,
    durum ? [durum] : []
  );
  return rows;
}
