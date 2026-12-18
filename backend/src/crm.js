// CRM entegrasyonu — WhatsApp görüşmelerini CRM öğrenci kayıtlarıyla eşitler.
//
// - Veli telefonu CRM'de varsa görüşme o kayda bağlanır, yoksa (kampüs belli
//   olunca) yeni kayıt açılır. Bu karar CRM'de verilir.
// - Görüşmenin WhatsApp panelindeki sorumlusu (operatör) CRM'de öğrencinin
//   arama sorumlusu olur; eşleştirme e-posta adresiyle yapılır.
// - Bot görüşmeyi insana devrettiğinde (analizde "handover") ve görüşmenin
//   sorumlusu yoksa, CRM'deki Devir Ayarları'na göre sorumlu atanır.
//
// Tüm çağrılar "ateşle ve unut": CRM'e ulaşılamazsa WhatsApp akışı durmaz,
// hata loglanır ve lead'e yazılır; bir sonraki değişiklikte yeniden denenir.

import { pool } from "./db.js";

const CRM_URL = () => (process.env.CRM_URL || "").replace(/\/$/, "");
const ANAHTAR = () => process.env.CRM_BOT_ANAHTARI || "";

export const DEVIR_SEBEPLERI = ["ucret", "sikayet", "insan_talebi", "hassas", "nakil"];

export function crmBagliMi() {
  return Boolean(CRM_URL() && ANAHTAR());
}

export async function crmTablolariniHazirla() {
  await pool.query(`
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS kanal text NOT NULL DEFAULT 'whatsapp';
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS devir_sebebi text;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS reklam_id text;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS reklam_basligi text;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS devir_tarihi timestamptz;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS crm_ogrenci_id integer;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS crm_senkron_tarihi timestamptz;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS crm_senkron_hata text;
    CREATE INDEX IF NOT EXISTS idx_operators_email_lower ON operators (lower(email));
  `);
}

async function crmIstek(yol, { method = "GET", body } = {}) {
  const res = await fetch(`${CRM_URL()}${yol}`, {
    method,
    headers: { "X-Bot-Anahtari": ANAHTAR(), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const veri = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`CRM ${res.status}: ${veri.hata || res.statusText}`);
  return veri;
}

// Aynı görüşme için eşzamanlı senkronları sıraya koy (art arda gelen mesajlarda
// CRM'de mükerrer kayıt/not oluşmasın).
const kuyruk = new Map();

export function crmSenkronla(leadId) {
  if (!crmBagliMi() || !leadId) return Promise.resolve(null);
  const onceki = kuyruk.get(leadId) || Promise.resolve();
  const yeni = onceki.catch(() => {}).then(() => senkronla(leadId));
  kuyruk.set(leadId, yeni);
  yeni.finally(() => { if (kuyruk.get(leadId) === yeni) kuyruk.delete(leadId); }).catch(() => {});
  return yeni.catch((e) => {
    console.error(`CRM senkron hatası (lead ${leadId}):`, e.message);
    return null;
  });
}

async function senkronla(leadId) {
  const { rows } = await pool.query(
    `SELECT l.*, o.email AS operator_email
       FROM leads l LEFT JOIN operators o ON o.id = l.operator_id
      WHERE l.id = $1`,
    [leadId]
  );
  const lead = rows[0];
  if (!lead) return null;
  // Instagram/Messenger'da telefon, veli yazana (ve analiz yakalayana) kadar bilinmez;
  // CRM kaydı telefonsuz açılamadığı için o zamana kadar senkron beklenir.
  const telefon = (lead.kanal || "whatsapp") === "whatsapp" ? (lead.wa_id || lead.phone) : lead.phone;
  if (!telefon) return null;
  const { rows: randevu } = await pool.query(
    `SELECT scheduled_at FROM appointments WHERE lead_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [leadId]
  );
  try {
    const sonuc = await crmIstek("/api/ajan/whatsapp-senkron/", {
      method: "POST",
      body: {
        whatsapp_lead_id: String(lead.id),
        telefon,
        kanal: lead.kanal || "whatsapp",
        kaynak: lead.source || "",
        reklam_id: lead.reklam_id || "",
        reklam_basligi: lead.reklam_basligi || "",
        veli_adi: lead.parent_name || "",
        ogrenci_adi: lead.student_name || "",
        ilce: lead.district || "",
        kampus: lead.campus || "",
        bolum: lead.department || "",
        sinif: lead.grade || "",
        asama: lead.stage || "",
        ozet: lead.ai_summary || "",
        sonraki_adim: lead.ai_next || "",
        randevu: randevu[0]?.scheduled_at ? new Date(randevu[0].scheduled_at).toISOString() : "",
        sorumlu_eposta: lead.operator_email || "",
        devir_sebebi: lead.devir_sebebi || "",
      },
    });
    await pool.query(
      `UPDATE leads SET crm_ogrenci_id = COALESCE($2, crm_ogrenci_id), crm_senkron_tarihi = now(),
              crm_senkron_hata = $3 WHERE id = $1`,
      [leadId, sonuc.ogrenci_id || null, (sonuc.uyarilar || []).join(" ") || null]
    );
    return sonuc;
  } catch (e) {
    await pool.query(`UPDATE leads SET crm_senkron_hata = $2 WHERE id = $1`, [leadId, e.message.slice(0, 500)]);
    throw e;
  }
}

// Bot devir sebebi tespit ettiğinde çağrılır. Devir yeni ise kaydeder; görüşmenin
// sorumlusu yoksa CRM Devir Ayarları'ndan kişiyi alıp atar. Atanan operatörün
// id'sini (ya da null) döner.
export async function devriIsle(lead, sebep) {
  if (!DEVIR_SEBEPLERI.includes(sebep) || lead.devir_sebebi === sebep) return null;
  await pool.query(
    `UPDATE leads SET devir_sebebi = $2, devir_tarihi = now(), ai_mode = 'draft' WHERE id = $1`,
    [lead.id, sebep]
  );
  console.log(`Devir: lead ${lead.id} → ${sebep} (AI taslak moduna alındı)`);
  if (lead.operator_id || !crmBagliMi()) return null;

  const { rows } = await pool.query(`SELECT campus FROM leads WHERE id = $1`, [lead.id]);
  const kampus = rows[0]?.campus;
  if (!kampus) return null;
  try {
    const hedef = await crmIstek(
      `/api/ajan/devir-hedefi/?${new URLSearchParams({ kampus, sebep })}`
    );
    if (!hedef.eposta) return null;
    const { rows: op } = await pool.query(
      `SELECT id FROM operators WHERE lower(email) = lower($1) AND active = true`,
      [hedef.eposta]
    );
    if (!op[0]) {
      console.warn(`Devir hedefi ${hedef.eposta} için WhatsApp panelinde aktif operatör yok.`);
      await pool.query(`UPDATE leads SET crm_senkron_hata = $2 WHERE id = $1`, [
        lead.id, `Devir hedefi ${hedef.ad || hedef.eposta} WhatsApp panelinde hesabı yok; görüşme atanmadı.`,
      ]);
      return null;
    }
    await pool.query(`UPDATE leads SET operator_id = $2 WHERE id = $1 AND operator_id IS NULL`, [lead.id, op[0].id]);
    return op[0].id;
  } catch (e) {
    console.error(`Devir hedefi alınamadı (lead ${lead.id}):`, e.message);
    return null;
  }
}

// İçerik Takvimi: zamanı gelen onaylı gönderileri CRM'in Instagram/Facebook'a
// yayınlamasını tetikler (CRM'de zamanlayıcı olmadığı için bu sunucu çağırır).
export async function icerikYayiniTetikle() {
  if (!crmBagliMi()) return;
  try {
    const sonuc = await crmIstek("/api/ajan/icerik-yayinla/", { method: "POST" });
    if (sonuc.yayinlandi || sonuc.hata) console.log("İçerik yayını:", JSON.stringify(sonuc));
  } catch (e) {
    console.error("İçerik yayını tetiklenemedi:", e.message);
  }
}

// Haftalık pazarlama özeti: CRM, Pazartesi 08:00'den sonra ilk çağrıda geçen haftanın özetini üretir.
export async function haftalikOzetTetikle() {
  if (!crmBagliMi()) return;
  try {
    const sonuc = await crmIstek("/api/ajan/haftalik-ozet/", { method: "POST" });
    if (sonuc.durum === "baslatildi") console.log("Haftalık pazarlama özeti başlatıldı.");
  } catch (e) {
    console.error("Haftalık özet tetiklenemedi:", e.message);
  }
}
