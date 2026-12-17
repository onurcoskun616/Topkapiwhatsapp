// Otomatik hatırlatma ayarları — panelden (Hatırlatmalar sekmesi) yönetilir.
//
//  takip_aktif         : yanıt vermeyen veliye hatırlatma gönderilsin mi
//  takip_gecikme_saat  : son mesajımızdan kaç saat sonra hatırlatılsın (1–20)
//  randevu_aktif       : randevudan bir gün önce veliye hatırlatma gönderilsin mi
//  sessiz_baslangic/bitis : bu saatler arasında (Türkiye saati) hiç mesaj gönderilmez
//
// Ayarlar "ayarlar" tablosunda tek satır (anahtar = 'hatirlatma') olarak tutulur.

import { pool } from "./db.js";

export const VARSAYILAN = {
  takip_aktif: true,
  takip_gecikme_saat: 2,
  randevu_aktif: true,
  sessiz_baslangic: 22,
  sessiz_bitis: 8,
};

// Açılışta tablo/alanlar yoksa oluşturur (elle SQL çalıştırmaya gerek kalmaz).
export async function hatirlatmaTablolariniHazirla() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ayarlar (
      anahtar text PRIMARY KEY,
      deger jsonb NOT NULL,
      guncelleyen text,
      guncelleme_tarihi timestamptz DEFAULT now()
    );
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS hatirlatma_turu text;
    ALTER TABLE leads ADD COLUMN IF NOT EXISTS hatirlatma_kapali boolean NOT NULL DEFAULT false;
    CREATE INDEX IF NOT EXISTS idx_messages_hatirlatma ON messages(created_at DESC) WHERE hatirlatma_turu IS NOT NULL;
  `);
}

export async function ayarGetir() {
  const { rows } = await pool.query(
    `SELECT deger, guncelleyen, guncelleme_tarihi FROM ayarlar WHERE anahtar = 'hatirlatma'`
  );
  return {
    ...VARSAYILAN,
    ...(rows[0]?.deger || {}),
    _guncelleyen: rows[0]?.guncelleyen || null,
    _guncelleme_tarihi: rows[0]?.guncelleme_tarihi || null,
  };
}

// Gelen değerleri doğrular; hatalıysa Error fırlatır.
export function ayarDogrula(girdi) {
  const ayar = { ...VARSAYILAN };
  const saat = (v, ad) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 23) throw new Error(`${ad} 0–23 arasında tam sayı olmalı.`);
    return n;
  };
  ayar.takip_aktif = Boolean(girdi.takip_aktif);
  ayar.randevu_aktif = Boolean(girdi.randevu_aktif);
  const g = Number(girdi.takip_gecikme_saat);
  // WhatsApp serbest mesajı 24 saatlik pencerede kabul eder; 22 saat sınırımız var.
  if (!Number.isInteger(g) || g < 1 || g > 20) throw new Error("Hatırlatma süresi 1–20 saat arasında olmalı.");
  ayar.takip_gecikme_saat = g;
  ayar.sessiz_baslangic = saat(girdi.sessiz_baslangic, "Sessiz saat başlangıcı");
  ayar.sessiz_bitis = saat(girdi.sessiz_bitis, "Sessiz saat bitişi");
  return ayar;
}

export async function ayarKaydet(girdi, operatorAdi) {
  const ayar = ayarDogrula(girdi);
  await pool.query(
    `INSERT INTO ayarlar (anahtar, deger, guncelleyen, guncelleme_tarihi)
     VALUES ('hatirlatma', $1, $2, now())
     ON CONFLICT (anahtar) DO UPDATE SET deger = EXCLUDED.deger,
       guncelleyen = EXCLUDED.guncelleyen, guncelleme_tarihi = now()`,
    [ayar, operatorAdi]
  );
  return ayarGetir();
}

// Türkiye saatine göre sessiz saatlerde miyiz? (ör. 22 → 8 gece yarısını aşar)
export function sessizSaatMi(ayar, simdi = new Date()) {
  const saat = (simdi.getUTCHours() + 3) % 24;
  const { sessiz_baslangic: b, sessiz_bitis: s } = ayar;
  if (b === s) return false;
  return b < s ? saat >= b && saat < s : saat >= b || saat < s;
}

// Panel listesi: son gönderilen hatırlatmalar
export async function sonHatirlatmalar(limit = 50) {
  const { rows } = await pool.query(
    `SELECT m.id, m.lead_id, m.body, m.hatirlatma_turu, m.created_at,
            l.name, l.parent_name, l.wa_id, l.campus
     FROM messages m JOIN leads l ON l.id = m.lead_id
     WHERE m.hatirlatma_turu IS NOT NULL
     ORDER BY m.created_at DESC
     LIMIT $1`,
    [limit]
  );
  return rows;
}
