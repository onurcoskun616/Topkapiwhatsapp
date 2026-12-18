import { config } from "dotenv";
config(); // .env varsa yükle, yoksa Railway env değişkenlerini kullan
// (rebuild tetiklemek için küçük yorum güncellemesi v2)
import express from "express";
import cors from "cors";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { supabase } from "./supabase.js";
import { pool } from "./db.js";
import { loginHandler, requireAuth } from "./auth.js";
import { ayarlariBaslat, ayarDurumu, crmAyarlariAktifMi } from "./ayarlar.js";
import { hatirlatmaTablolariniHazirla, ayarGetir, ayarKaydet, sessizSaatMi, sonHatirlatmalar } from "./hatirlatma.js";
import { sendTemplate, parseIncoming, getMediaInfo, downloadMedia } from "./whatsapp.js";
import { sendText, sendMedia, yaziyorGoster, parseSosyal, profilAdi, sayfayiAboneEt, kanalOf, sosyalAyarliMi } from "./sosyal.js";
import { analyzeConversation, generateReply, generateFollowUp, generateAppointmentReminder } from "./openai.js";
import { matchFaq } from "./faq.js";
import { yorumTablolariniHazirla, parseYorumlar, yorumuIsle, yorumYanitla, yorumYoksay, yorumListesi, yorumAyarGetir, yorumAyarKaydet } from "./yorumlar.js";
import { crmTablolariniHazirla, crmSenkronla, devriIsle, icerikYayiniTetikle, haftalikOzetTetikle } from "./crm.js";
import ExcelJS from "exceljs";
import multer from "multer";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IS_PROD = process.env.NODE_ENV === "production";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

// Yüklenen medya dosyaları sunucu diskinde tutulur ve /medya altında yayınlanır.
// WhatsApp medyayı bağlantıdan indirdiği için adres herkese açık olmalıdır.
const MEDIA_DIR = process.env.MEDIA_DIR || path.join(__dirname, "../data/media");
fs.mkdirSync(MEDIA_DIR, { recursive: true });
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");

// Zorunlu ayarlar. WhatsApp/OpenAI anahtarları CRM'den (Entegrasyonlar sayfası)
// ya da .env'den gelir; üretimde ikisinden biri mutlaka tanımlı olmalı.
for (const key of ["DATABASE_URL", "AUTH_SECRET", ...(IS_PROD ? ["PUBLIC_URL"] : [])]) {
  if (!process.env[key]) {
    console.error(`HATA: ${key} ortam değişkeni tanımlı değil. Sistem başlatılmadı.`);
    process.exit(1);
  }
}
if (IS_PROD && !crmAyarlariAktifMi() && !process.env.WHATSAPP_APP_SECRET) {
  console.error("HATA: CRM_URL + CRM_BOT_ANAHTARI ya da WHATSAPP_APP_SECRET tanımlı değil. Sistem başlatılmadı.");
  process.exit(1);
}
await ayarlariBaslat();
await hatirlatmaTablolariniHazirla();
await crmTablolariniHazirla();
await yorumTablolariniHazirla();
sayfayiAboneEt();
setInterval(() => sayfayiAboneEt(), 10 * 60 * 1000);
if (IS_PROD && !process.env.WHATSAPP_APP_SECRET) {
  console.error("UYARI: Meta App Secret henüz yok; CRM Entegrasyonlar sayfasından girilene kadar webhook istekleri reddedilecek.");
}

const app = express();
app.set("trust proxy", 1); // Caddy arkasında gerçek istemci IP'si için
app.disable("x-powered-by");
app.use(express.json({
  limit: "2mb",
  verify: (req, _res, buf) => { req.rawBody = buf; },
}));

// Panel aynı adresten sunulduğu için normalde CORS gerekmez. İzin verilen tek
// ek kaynaklar: Android uygulaması (Capacitor) ve PANEL_ORIGIN'de listelenenler.
const ALLOWED_ORIGINS = new Set([
  "https://localhost", "capacitor://localhost", "http://localhost",
  ...(process.env.PANEL_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean),
]);
app.use(cors({
  origin: (origin, cb) => cb(null, !origin || ALLOWED_ORIGINS.has(origin)),
}));

// "Click to WhatsApp" reklamından geldiyse referral bilgisine göre mecrayı belirle
function detectSource(referral) {
  if (!referral) return "Web Sitesi Butonu";
  const url = (referral.source_url || "").toLowerCase();
  if (url.includes("instagram.com")) return "Instagram";
  if (url.includes("facebook.com") || url.includes("fb.me")) return "WhatsApp Reklam";
  if (referral.source_type === "ad") return "WhatsApp Reklam";
  return "Web Sitesi Butonu";
}

// Reklamdan gelen ilk mesajın reklam kimliği ve başlığı (WhatsApp "click to chat" ve Instagram/Messenger reklamları)
function reklamBilgisi(referral) {
  if (!referral) return {};
  const id = referral.source_id || referral.ad_id || null;
  const baslik = referral.headline || referral.ads_context_data?.ad_title || referral.body || null;
  if (!id && !baslik) return {};
  return { reklam_id: id ? String(id).slice(0, 100) : null, reklam_basligi: baslik ? String(baslik).slice(0, 200) : null };
}

// Analiz sonucunu lead'e ve gerekirse randevu tablosuna işle
async function applyAnalysis(lead, analysis) {
  await supabase.from("leads").update({
    department: analysis.department || lead.department,
    grade: analysis.grade || lead.grade,
    parent_name: analysis.parent_name || lead.parent_name,
    student_name: analysis.student_name || lead.student_name,
    name: analysis.parent_name || lead.name,
    campus: analysis.campus || lead.campus,
    district: analysis.district || lead.district,
    stage: analysis.stage || lead.stage,
    ai_score: analysis.score ?? lead.ai_score,
    ai_summary: analysis.summary, ai_next: analysis.next,
    ai_evaluated: true,
  }).eq("id", lead.id);

  if (analysis.appointment_date) {
    // LLM saati Türkiye yerel saati olarak veriyor (TZ belirtmeden) — UTC olarak
    // yorumlanmaması için +03:00 ofsetini ekleyip doğru UTC anına çeviriyoruz.
    const raw = analysis.appointment_date.replace(/Z$/, "").replace(/([+-]\d{2}:\d{2})$/, "");
    const when = new Date(`${raw}+03:00`);
    if (!isNaN(when.getTime())) {
      const { data: existing } = await supabase
        .from("appointments").select("id").eq("lead_id", lead.id)
        .eq("confirmed", false).order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (existing) {
        await supabase.from("appointments").update({ scheduled_at: when.toISOString() }).eq("id", existing.id);
      } else {
        await supabase.from("appointments").insert({ lead_id: lead.id, scheduled_at: when.toISOString() });
      }
    }
  }

  // Instagram/Messenger: veli telefon yazdıysa kaydet (CRM'e bağlanmak için gerekli)
  if ((lead.kanal || "whatsapp") !== "whatsapp" && analysis.phone) {
    let tel = String(analysis.phone).replace(/\D/g, "");
    if (tel.startsWith("0")) tel = "90" + tel.slice(1);
    if (tel.length === 10 && tel.startsWith("5")) tel = "90" + tel;
    if (/^905\d{9}$/.test(tel)) {
      await pool.query(`UPDATE leads SET phone = $2 WHERE id = $1 AND (phone IS NULL OR phone = '')`, [lead.id, tel]);
    }
  }

  // Bot insana devir tespit ettiyse: kaydet, AI'ı taslak moduna al, sorumlu yoksa CRM kuralıyla ata
  if (analysis.handover) await devriIsle(lead, analysis.handover);
  crmSenkronla(lead.id);
}

// ---------- Sağlık kontrolü ----------
app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, db: true, ayarlar: ayarDurumu(), ts: Date.now() });
  } catch {
    res.status(503).json({ ok: false, db: false, ts: Date.now() });
  }
});

// Medya dosyaları (WhatsApp'ın indirebilmesi için herkese açık)
app.use("/medya", express.static(MEDIA_DIR, { index: false, dotfiles: "deny", maxAge: "7d" }));

// ============================================================
// WHATSAPP WEBHOOK
// ============================================================

// Meta webhook doğrulama (kurulumda bir kez)
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && process.env.WHATSAPP_VERIFY_TOKEN && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// Meta'dan gelen isteğin imzasını doğrula (X-Hub-Signature-256).
// WHATSAPP_APP_SECRET yalnızca geliştirme ortamında boş bırakılabilir;
// üretimde anahtar yoksa (CRM'den henüz gelmediyse) tüm istekler reddedilir.
function verifyMetaSignature(req) {
  const appSecret = process.env.WHATSAPP_APP_SECRET;
  if (!appSecret) return !IS_PROD;
  const signature = req.get("X-Hub-Signature-256");
  if (!signature || !req.rawBody) return false;
  const expected = "sha256=" + crypto
    .createHmac("sha256", appSecret)
    .update(req.rawBody)
    .digest("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  } catch {
    return false;
  }
}

// Gelen mesajlar
app.post("/webhook", async (req, res) => {
  if (!verifyMetaSignature(req)) {
    console.warn("Webhook imza doğrulaması başarısız, istek reddedildi.");
    return res.sendStatus(403);
  }
  res.sendStatus(200); // Meta'ya hemen 200 dön
  const mesajlar = req.body?.object === "whatsapp_business_account"
    ? [parseIncoming(req.body)].filter(Boolean)
    : parseSosyal(req.body);
  for (const msg of mesajlar) await gelenMesajiIsle(msg);
  for (const yorum of parseYorumlar(req.body)) {
    await yorumuIsle(yorum).catch((e) => console.error("Yorum işleme hatası:", e.message));
  }
});

const KANAL_KAYNAK = { instagram: "Instagram DM", facebook: "Facebook Messenger" };

// Personelin Instagram/Facebook uygulamasından doğrudan yazdığı mesajlar (echo) panele de düşsün
async function echoKaydet(msg) {
  const { data: lead } = await supabase.from("leads").select("id").eq("wa_id", msg.waId).maybeSingle();
  if (!lead) return;
  // Panelden/bottan gönderilen mesajın kopyası mı? (aynı metin, son 10 dakika)
  const { rows: ayni } = await pool.query(
    `SELECT id FROM messages WHERE lead_id = $1 AND direction = 'out' AND body = $2
        AND created_at > now() - interval '10 minutes' AND (wa_message_id IS NULL OR wa_message_id = $3) LIMIT 1`,
    [lead.id, msg.text, msg.waMessageId]
  );
  if (ayni[0]) {
    await pool.query(`UPDATE messages SET wa_message_id = $2 WHERE id = $1 AND wa_message_id IS NULL`, [ayni[0].id, msg.waMessageId]);
    return;
  }
  await supabase.from("messages").insert({
    lead_id: lead.id, direction: "out", body: msg.text, type: msg.type,
    media_url: msg.mediaUrl || null, wa_message_id: msg.waMessageId, by_ai: false,
  });
}

async function gelenMesajiIsle(msg) {
  try {
    // Meta aynı mesajı birden fazla kez gönderebilir (retry) — daha önce işlendiyse atla
    if (msg.waMessageId) {
      const { data: existing } = await supabase
        .from("messages").select("id").eq("wa_message_id", msg.waMessageId).maybeSingle();
      if (existing) return;
    }
    if (msg.echo) return await echoKaydet(msg);

    // 1) Lead var mı, yoksa oluştur
    let { data: lead, error: bulmaHatasi } = await supabase
      .from("leads").select("*").eq("wa_id", msg.waId).maybeSingle();
    if (bulmaHatasi) console.error("Görüşme aranamadı:", msg.waId, bulmaHatasi.message);

    if (!lead) {
      const { data: created, error: olusturmaHatasi } = await supabase
        .from("leads")
        .insert(msg.kanal && msg.kanal !== "whatsapp"
          ? { wa_id: msg.waId, kanal: msg.kanal, name: (await profilAdi(msg.waId)) || KANAL_KAYNAK[msg.kanal],
              phone: null, stage: "yeni", source: (msg.referral?.ad_id || msg.referral?.source === "ADS") ? `${KANAL_KAYNAK[msg.kanal]} Reklam` : KANAL_KAYNAK[msg.kanal],
              ...reklamBilgisi(msg.referral) }
          : { wa_id: msg.waId, name: msg.name, phone: msg.waId, stage: "yeni", source: detectSource(msg.referral),
              ...reklamBilgisi(msg.referral) })
        .select().single();
      if (olusturmaHatasi) {
        console.error("Görüşme oluşturulamadı:", msg.waId, olusturmaHatasi.message);
        // Aynı numara için kayıt zaten varsa (eşzamanlı mesaj) onu kullan
        ({ data: lead } = await supabase.from("leads").select("*").eq("wa_id", msg.waId).maybeSingle());
      } else {
        lead = created;
      }
      if (!lead) return;
    }

    // 2) Mesajı kaydet
    await supabase.from("messages").insert({
      lead_id: lead.id, direction: "in", body: msg.text,
      type: msg.type, media_url: msg.mediaId || msg.mediaUrl || null, wa_message_id: msg.waMessageId,
    });
    await supabase.from("leads")
      .update({ last_message_at: new Date().toISOString() })
      .eq("id", lead.id);

    // 3) AI aktifse otomatik analiz + (mode'a göre) yanıt
    if (lead.ai_enabled) {
      // Veliye "yazıyor..." göstergesi göster (yanıt hazırlanırken)
      try { await yaziyorGoster(msg); } catch (e) { console.error("Yazıyor göstergesi hatası:", e.message); }

      const { data: msgs } = await supabase
        .from("messages").select("*").eq("lead_id", lead.id).order("created_at");

      // Sık sorulan sorular için OpenAI'a gitmeden hazır cevap dene
      const faqAnswer = matchFaq(msg.text);
      if (faqAnswer && lead.ai_mode === "auto") {
        await sendText(msg.waId, faqAnswer);
        await supabase.from("messages").insert({
          lead_id: lead.id, direction: "out", body: faqAnswer, by_ai: true,
        });
        return;
      }

      // analiz
      const analysis = await analyzeConversation(msgs);
      if (analysis) await applyAnalysis(lead, analysis);

      // yanıt
      const { data: guncel } = await supabase.from("leads").select("kanal, phone").eq("id", lead.id).single();
      const reply = await generateReply(msgs, kanalNotu(guncel));
      if (lead.ai_mode === "auto") {
        await sendText(msg.waId, reply);
        await supabase.from("messages").insert({
          lead_id: lead.id, direction: "out", body: reply, by_ai: true,
        });
      } else {
        await supabase.from("leads").update({ ai_draft: reply }).eq("id", lead.id);
      }
    }
  } catch (e) {
    console.error("Webhook işleme hatası:", e.message);
  }
}

// Instagram/Messenger'da botun telefon numarası istemesi için yanıt üretimine eklenen not
function kanalNotu(lead) {
  const kanal = lead?.kanal || "whatsapp";
  if (kanal === "whatsapp") return "";
  const ad = kanal === "instagram" ? "Instagram" : "Facebook Messenger";
  return lead.phone
    ? `Bu görüşme ${ad} üzerinden yürüyor; velinin telefonu alındı (${lead.phone}).`
    : `Bu görüşme ${ad} üzerinden yürüyor ve velinin telefon numarası henüz yok. Veli ilgi gösterdiğinde ` +
      `(bölüm/kampüs sorduğunda, randevu ya da kayıt konuşulduğunda) kayıt danışmanımızın kendisini arayabilmesi ` +
      `ve WhatsApp'tan bilgi gönderebilmesi için cep telefonu numarasını nazikçe rica et. Bir kez sor, ısrar etme.`;
}

// ============================================================
// PANEL API
// ============================================================

// Giriş — oturum gerektirmeyen tek API ucu
app.post("/api/auth/login", (req, res) => loginHandler(req, res).catch((e) => {
  console.error("Giriş hatası:", e.message);
  res.status(500).json({ error: "Giriş sırasında hata oluştu." });
}));

// Bundan sonraki tüm /api uçları oturum ister
app.use("/api", (req, res, next) => requireAuth(req, res, next).catch((e) => {
  console.error("Oturum kontrol hatası:", e.message);
  res.status(500).json({ error: "Oturum kontrol edilemedi." });
}));

app.get("/api/auth/me", (req, res) => res.json({ operator: req.operator, crm_url: (process.env.CRM_URL || "").replace(/\/$/, "") }));

// ---------- Otomatik hatırlatma ayarları (panel → Hatırlatmalar) ----------
app.get("/api/ayarlar/hatirlatma", async (req, res) => {
  try {
    res.json({ ayar: await ayarGetir(), sunucuda_acik: JOBS_ON, duzenleyebilir: req.operator.role === "admin" });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put("/api/ayarlar/hatirlatma", async (req, res) => {
  if (req.operator.role !== "admin") return res.status(403).json({ error: "Bu ayarı yalnızca yöneticiler değiştirebilir." });
  try {
    const ayar = await ayarKaydet(req.body || {}, req.operator.name || req.operator.email);
    console.log(`Hatırlatma ayarları güncellendi (${req.operator.email})`);
    res.json({ ayar, sunucuda_acik: JOBS_ON, duzenleyebilir: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---- Instagram/Facebook yorumları ----
app.get("/api/yorumlar", async (req, res) => {
  try { res.json(await yorumListesi({ durum: req.query.durum || null })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/yorumlar/:id/yanitla", async (req, res) => {
  try {
    await yorumYanitla(req.params.id, { herkese: req.body?.herkese, ozel: req.body?.ozel }, req.operator.name || req.operator.email);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/yorumlar/:id/yoksay", async (req, res) => {
  await yorumYoksay(req.params.id, req.operator.name || req.operator.email);
  res.json({ ok: true });
});
app.get("/api/ayarlar/yorum", async (req, res) => {
  res.json({ ayar: await yorumAyarGetir(), duzenleyebilir: req.operator.role === "admin", bagli: sosyalAyarliMi() });
});
app.put("/api/ayarlar/yorum", async (req, res) => {
  if (req.operator.role !== "admin") return res.status(403).json({ error: "Bu ayarı yalnızca yöneticiler değiştirebilir." });
  res.json({ ayar: await yorumAyarKaydet(req.body || {}, req.operator.name || req.operator.email), duzenleyebilir: true, bagli: sosyalAyarliMi() });
});

app.get("/api/hatirlatmalar", async (_req, res) => {
  try { res.json(await sonHatirlatmalar(50)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Görüşme listesi (filtreler: campus, stage, since)
app.get("/api/leads", async (req, res) => {
  let q = supabase.from("leads").select("*").order("last_message_at", { ascending: false });
  if (req.query.campus) q = q.eq("campus", req.query.campus);
  if (req.query.stage) q = q.eq("stage", req.query.stage);
  const { data, error } = await q;
  if (error) return res.status(500).json({ error: error.message });

  const ids = (data || []).map((l) => l.id);
  let appts = [];
  if (ids.length) {
    const { data: a } = await supabase.from("appointments").select("*").in("lead_id", ids).order("scheduled_at", { ascending: false });
    appts = a || [];
  }
  let lastDirByLead = {};
  if (ids.length) {
    const { data: msgs } = await supabase
      .from("messages").select("lead_id, direction, created_at").in("lead_id", ids)
      .order("created_at", { ascending: false });
    for (const m of msgs || []) {
      if (!(m.lead_id in lastDirByLead)) lastDirByLead[m.lead_id] = m.direction;
    }
  }
  const result = (data || []).map((l) => ({
    ...l,
    appointment: appts.find((a) => a.lead_id === l.id) || null,
    last_direction: lastDirByLead[l.id] || null,
  }));
  res.json(result);
});

// Tek görüşme + mesajlar
app.get("/api/leads/:id", async (req, res) => {
  const { data: lead } = await supabase.from("leads").select("*").eq("id", req.params.id).single();
  const { data: messages } = await supabase
    .from("messages").select("*").eq("lead_id", req.params.id).order("created_at");
  const { data: appointment } = await supabase
    .from("appointments").select("*").eq("lead_id", req.params.id).order("scheduled_at", { ascending: false }).limit(1).maybeSingle();
  res.json({ lead: { ...lead, appointment: appointment || null }, messages });
});

// Görüşmenin randevusunu oluştur/güncelle/sil
app.put("/api/leads/:id/appointment", async (req, res) => {
  const { scheduled_at } = req.body;
  if (!scheduled_at) {
    await supabase.from("appointments").delete().eq("lead_id", req.params.id);
    return res.json({ ok: true, appointment: null });
  }
  const { data: existing } = await supabase
    .from("appointments").select("id").eq("lead_id", req.params.id).order("scheduled_at", { ascending: false }).limit(1).maybeSingle();
  let result;
  if (existing) {
    ({ data: result } = await supabase.from("appointments").update({ scheduled_at, confirmed: false }).eq("id", existing.id).select().single());
  } else {
    ({ data: result } = await supabase.from("appointments").insert({ lead_id: req.params.id, scheduled_at }).select().single());
  }
  crmSenkronla(req.params.id);
  res.json({ ok: true, appointment: result });
});

// Güncelle (aşama, bölüm, sınıf, ai_mode, ai_enabled)
app.patch("/api/leads/:id", async (req, res) => {
  const allowed = ["stage", "department", "grade", "ai_mode", "ai_enabled", "ai_evaluated", "campus", "source", "operator_id", "name", "parent_name", "student_name", "district", "hatirlatma_kapali"];
  const patch = {};
  for (const k of allowed) if (k in req.body) patch[k] = req.body[k];
  if ("operator_id" in patch && patch.operator_id) {
    const { rows } = await pool.query(`SELECT id FROM operators WHERE id = $1 AND active = true`, [patch.operator_id]);
    if (!rows[0]) return res.status(400).json({ error: "Geçersiz operatör." });
  }
  if ("operator_id" in patch && !patch.operator_id) patch.operator_id = null;
  const { data, error } = await supabase.from("leads").update(patch).eq("id", req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  const CRM_ALANLARI = ["stage", "department", "grade", "campus", "operator_id", "parent_name", "student_name", "district"];
  if (CRM_ALANLARI.some((k) => k in patch)) crmSenkronla(req.params.id);
  res.json(data);
});

// Sorumlu seçimi için aktif operatörler
app.get("/api/operators", async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT id, name, email, campus FROM operators WHERE active = true ORDER BY name`
  );
  res.json(rows);
});

// Veliye mesaj gönder (operatör veya onaylı taslak)
app.post("/api/leads/:id/send", async (req, res) => {
  const { text, byAI, media } = req.body; // media: { type: image|video|document, url, name }
  const { data: lead } = await supabase.from("leads").select("wa_id, operator_id").eq("id", req.params.id).single();
  try {
    if (media) {
      await sendMedia(lead.wa_id, media.type, media.url, media.type === "document" ? media.name : null);
      await supabase.from("messages").insert({
        lead_id: req.params.id, direction: "out", body: media.name || "", by_ai: !!byAI,
        type: media.type, media_url: media.url,
      });
    } else {
      await sendText(lead.wa_id, text);
      await supabase.from("messages").insert({
        lead_id: req.params.id, direction: "out", body: text, by_ai: !!byAI,
      });
    }
    if (byAI) await supabase.from("leads").update({ ai_draft: null }).eq("id", req.params.id);
    // Sorumlusu olmayan görüşmeye mesaj yazan operatör görüşmeyi üstlenir (CRM'de de arama sorumlusu olur)
    let operator_id = lead.operator_id;
    if (!operator_id) {
      await pool.query(`UPDATE leads SET operator_id = $2 WHERE id = $1 AND operator_id IS NULL`, [req.params.id, req.operator.id]);
      operator_id = req.operator.id;
      crmSenkronla(req.params.id);
    }
    res.json({ ok: true, operator_id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// AI taslağı düzenlenip gönderildiğinde geri bildirimi kaydet (prompt iyileştirme için)
app.post("/api/leads/:id/feedback", async (req, res) => {
  const { original, edited } = req.body;
  const { error } = await supabase.from("ai_feedback").insert({
    lead_id: req.params.id, original, edited,
  });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

// WhatsApp medyasını panele aktar (Meta medya URL'leri auth + süreli olduğu için proxy gerekir)
app.get("/api/media-proxy/:mediaId", async (req, res) => {
  try {
    const info = await getMediaInfo(req.params.mediaId);
    const upstream = await downloadMedia(info.url);
    res.setHeader("Content-Type", info.mime_type || "application/octet-stream");
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// LLM ile analiz et
app.post("/api/leads/:id/analyze", async (req, res) => {
  const { data: lead } = await supabase.from("leads").select("*").eq("id", req.params.id).single();
  const { data: msgs } = await supabase.from("messages").select("*").eq("lead_id", req.params.id).order("created_at");
  const analysis = await analyzeConversation(msgs);
  if (!analysis) return res.status(500).json({ error: "Analiz başarısız" });
  await applyAnalysis(lead, analysis);
  res.json(analysis);
});

// LLM yanıt üret (auto→gönder, draft→döndür)
app.post("/api/leads/:id/reply", async (req, res) => {
  const { data: lead } = await supabase.from("leads").select("*").eq("id", req.params.id).single();
  const { data: msgs } = await supabase.from("messages").select("*").eq("lead_id", req.params.id).order("created_at");
  const reply = await generateReply(msgs, kanalNotu(lead));
  if (lead.ai_mode === "auto") {
    await sendText(lead.wa_id, reply);
    await supabase.from("messages").insert({ lead_id: lead.id, direction: "out", body: reply, by_ai: true });
    return res.json({ sent: true, reply });
  }
  await supabase.from("leads").update({ ai_draft: reply }).eq("id", lead.id);
  res.json({ draft: true, reply });
});

// Yarınki teyit bekleyen randevular
app.get("/api/appointments/pending", async (_req, res) => {
  const start = new Date(); start.setDate(start.getDate() + 1); start.setHours(0, 0, 0, 0);
  const end = new Date(start); end.setHours(23, 59, 59, 999);
  const { data } = await supabase.from("appointments").select("*, leads(name, campus, wa_id)")
    .eq("confirmed", false).gte("scheduled_at", start.toISOString()).lte("scheduled_at", end.toISOString());
  res.json(data || []);
});

app.patch("/api/appointments/:id/confirm", async (req, res) => {
  const { data, error } = await supabase.from("appointments").update({ confirmed: true }).eq("id", req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.get("/api/templates", async (_req, res) => {
  const { data } = await supabase.from("templates").select("*").order("created_at");
  res.json(data || []);
});

app.post("/api/templates", async (req, res) => {
  const { title, body, meta_name } = req.body;
  if (!title || !body) return res.status(400).json({ error: "title ve body zorunlu" });
  const { data, error } = await supabase
    .from("templates").insert({ title, body, meta_name: meta_name || null }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.delete("/api/templates/:id", async (req, res) => {
  const { error } = await supabase.from("templates").delete().eq("id", req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});

app.get("/api/media", async (_req, res) => {
  const { data } = await supabase.from("media").select("*").order("created_at");
  res.json(data || []);
});

app.post("/api/media/upload", upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Dosya bulunamadı" });
  const { name, type } = req.body;
  if (!name || !type) return res.status(400).json({ error: "name ve type zorunlu" });

  const rawExt = req.file.originalname.includes(".") ? req.file.originalname.split(".").pop() : "";
  const ext = rawExt.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
  const fileName = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${ext ? "." + ext : ""}`;

  try {
    await fs.promises.writeFile(path.join(MEDIA_DIR, fileName), req.file.buffer);
  } catch (e) {
    return res.status(500).json({ error: "Dosya kaydedilemedi: " + e.message });
  }
  const publicUrl = `${PUBLIC_URL}/medya/${fileName}`;

  const { data, error } = await supabase
    .from("media").insert({ name, type, storage_url: publicUrl }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.post("/api/media", async (req, res) => {
  const { name, type, storage_url } = req.body;
  if (!name || !type || !storage_url) return res.status(400).json({ error: "name, type ve storage_url zorunlu" });
  const { data, error } = await supabase
    .from("media").insert({ name, type, storage_url }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

app.delete("/api/media/:id", async (req, res) => {
  const { error } = await supabase.from("media").delete().eq("id", req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ ok: true });
});


// Raporlama metrikleri
app.get("/api/reports", async (req, res) => {
  const period = req.query.period || "Haftalık";
  const since = new Date();
  if (period === "Günlük") since.setTime(trGunBaslangici(trBugun()).getTime()); // Türkiye saatiyle bugün 00:00
  else if (period === "Haftalık") since.setDate(since.getDate() - 7);
  else if (period === "Aylık") since.setDate(since.getDate() - 30);
  else since.setDate(since.getDate() - 365);

  const { data: allLeads } = await supabase.from("leads").select("*");
  const { data: operators } = await supabase.from("operators").select("id, name");
  const opName = Object.fromEntries((operators || []).map((o) => [o.id, o.name]));

  const leads = (allLeads || []).filter((l) => new Date(l.started_at || l.created_at) >= since);

  const total = leads.length;
  const olumlu = leads.filter((l) => ["olumlu", "randevu", "kayit"].includes(l.stage)).length;
  const randevu = leads.filter((l) => ["randevu", "kayit"].includes(l.stage)).length;
  const kayit = leads.filter((l) => l.stage === "kayit").length;
  const convRate = total ? Math.round((kayit / total) * 100) : 0;

  const srcDist = {}, depDist = {}, stageDist = {};
  for (const l of leads) {
    if (l.source) srcDist[l.source] = (srcDist[l.source] || 0) + 1;
    if (l.department) depDist[l.department] = (depDist[l.department] || 0) + 1;
    stageDist[l.stage] = (stageDist[l.stage] || 0) + 1;
  }

  // Yanıt süreleri (veli mesajı -> bir sonraki operatör/AI mesajı arası)
  let respTimes = [];
  const opStats = {};
  const ids = leads.map((l) => l.id);
  if (ids.length) {
    const { data: msgs } = await supabase
      .from("messages").select("lead_id, direction, created_at").in("lead_id", ids).order("created_at");
    const byLead = {};
    for (const m of msgs || []) (byLead[m.lead_id] ??= []).push(m);
    for (const l of leads) {
      const arr = byLead[l.id] || [];
      const times = [];
      for (let i = 0; i < arr.length - 1; i++) {
        if (arr[i].direction === "in" && arr[i + 1].direction === "out") {
          times.push((new Date(arr[i + 1].created_at) - new Date(arr[i].created_at)) / 60000);
        }
      }
      respTimes.push(...times);
      const opId = l.operator_id || "unassigned";
      opStats[opId] ??= { total: 0, kayit: 0, respTimes: [] };
      opStats[opId].total++;
      if (l.stage === "kayit") opStats[opId].kayit++;
      opStats[opId].respTimes.push(...times);
    }
  }
  const avgResp = respTimes.length ? Math.round(respTimes.reduce((a, b) => a + b, 0) / respTimes.length) : 0;
  const fastRate = respTimes.length ? Math.round((respTimes.filter((t) => t <= 15).length / respTimes.length) * 100) : 0;

  const opPerf = Object.entries(opStats).map(([id, s]) => ({
    operator: opName[id] || "Atanmamış",
    total: s.total,
    kayit: s.kayit,
    convRate: s.total ? Math.round((s.kayit / s.total) * 100) : 0,
    avgResp: s.respTimes.length ? Math.round(s.respTimes.reduce((a, b) => a + b, 0) / s.respTimes.length) : 0,
  }));

  // Son 30 gün: günlük yeni görüşme + kayıt sayısı
  const DAYNAMES = ["Pazar", "Pazartesi", "Salı", "Çarşamba", "Perşembe", "Cuma", "Cumartesi"];
  const last30 = [];
  for (let k = 29; k >= 0; k--) {
    const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - k);
    const next = new Date(d); next.setDate(d.getDate() + 1);
    const started = (allLeads || []).filter((l) => {
      const dt = new Date(l.started_at || l.created_at); return dt >= d && dt < next;
    }).length;
    const reg = (allLeads || []).filter((l) => l.registered_at && new Date(l.registered_at) >= d && new Date(l.registered_at) < next).length;
    last30.push({ date: d.toISOString().slice(0, 10), label: `${d.getDate()}.${d.getMonth() + 1}`, started, reg, dow: d.getDay() });
  }

  // Haftanın günü kırılımı (tüm zamanlar)
  const byDow = DAYNAMES.map((name, i) => ({
    name,
    start: (allLeads || []).filter((l) => new Date(l.started_at || l.created_at).getDay() === i).length,
    reg: (allLeads || []).filter((l) => l.registered_at && new Date(l.registered_at).getDay() === i).length,
  }));
  const topRegDate = last30.reduce((a, b) => (b.reg > a.reg ? b : a), last30[0]);

  res.json({
    period, total, olumlu, randevu, kayit, convRate, avgResp, fastRate,
    today: last30[last30.length - 1].started,
    srcDist, depDist, stageDist, opPerf, last30, byDow, topRegDate,
  });
});

// Excel raporu: tüm görüşmeler (telefon, veli/öğrenci adı, ilçe, kampüs,
// aşama, randevu tarihi, AI analiz, kayıt tahmini vb.)
// Tarih aralığı ?from=YYYY-MM-DD&to=YYYY-MM-DD veya ?period=Günlük|Haftalık|Aylık|Yıllık
// Tarihler Türkiye saatine göre yorumlanır (sunucu UTC çalışır; Türkiye UTC+3, yaz saati yok).
const TR_TZ = "Europe/Istanbul";
const GUN_RE = /^\d{4}-\d{2}-\d{2}$/;
function trGunBaslangici(gun) { return new Date(`${gun}T00:00:00.000+03:00`); }
function trGunBitisi(gun) { return new Date(`${gun}T23:59:59.999+03:00`); }
function trBugun() { return new Date().toLocaleDateString("sv-SE", { timeZone: TR_TZ }); } // YYYY-AA-GG
function trTarihSaat(d) { return d ? new Date(d).toLocaleString("tr-TR", { timeZone: TR_TZ }) : ""; }

app.get("/api/export/leads", async (req, res) => {
  let { from, to, period } = req.query;
  if ((from && !GUN_RE.test(from)) || (to && !GUN_RE.test(to))) {
    return res.status(400).json({ error: "Tarih YYYY-AA-GG biçiminde olmalı." });
  }
  if (from && to && from > to) [from, to] = [to, from]; // ters girilen aralığı düzelt
  let since, until, etiket;
  if (from || to) {
    since = from ? trGunBaslangici(from) : new Date(0);
    until = to ? trGunBitisi(to) : new Date();
    etiket = `${from || "baslangic"}_${to || trBugun()}`;
  } else {
    until = new Date();
    since = trGunBaslangici(trBugun());
    if (period === "Aylık") since.setDate(since.getDate() - 30);
    else if (period === "Yıllık") since.setDate(since.getDate() - 365);
    else if (period !== "Günlük") since.setDate(since.getDate() - 7); // Haftalık (varsayılan)
    etiket = `${(period || "Haftalık").toLowerCase()}_${trBugun()}`;
  }

  // Görüşme başlangıç tarihine göre filtrelenir (raporlar ve Excel'deki sütunla aynı alan)
  const { data: leads, error } = await supabase
    .from("leads")
    .select("*, appointments(scheduled_at)")
    .gte("started_at", since.toISOString())
    .lte("started_at", until.toISOString())
    .order("started_at", { ascending: false });
  if (error) return res.status(500).json({ error: error.message });

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Görüşmeler");
  ws.columns = [
    { header: "Telefon", key: "phone", width: 16 },
    { header: "Kanal", key: "kanal", width: 12 },
    { header: "Veli Adı Soyadı", key: "parent_name", width: 24 },
    { header: "Öğrenci Adı Soyadı", key: "student_name", width: 24 },
    { header: "İlçe", key: "district", width: 16 },
    { header: "Kampüs", key: "campus", width: 16 },
    { header: "Bölüm", key: "department", width: 18 },
    { header: "Sınıf", key: "grade", width: 10 },
    { header: "Aşama", key: "stage", width: 12 },
    { header: "Randevu Tarihi", key: "appointment", width: 20 },
    { header: "AI Analiz Özeti", key: "ai_summary", width: 50 },
    { header: "Kayıt Tahmini (%)", key: "ai_score", width: 16 },
    { header: "Görüşme Başlangıcı", key: "started_at", width: 20 },
  ];
  ws.getRow(1).font = { bold: true };

  const stageLabels = { yeni: "Yeni", olumlu: "Olumlu", olumsuz: "Olumsuz", randevu: "Randevu", kayit: "Kayıt" };

  for (const l of leads || []) {
    const apptDates = (l.appointments || []).map((a) => a.scheduled_at).filter(Boolean).sort();
    const lastAppt = apptDates[apptDates.length - 1];
    ws.addRow({
      phone: l.phone || (kanalOf(l.wa_id) === "whatsapp" ? l.wa_id : "") || "",
      kanal: { whatsapp: "WhatsApp", instagram: "Instagram", facebook: "Messenger" }[kanalOf(l.wa_id)],
      parent_name: l.parent_name || "",
      student_name: l.student_name || "",
      district: l.district || "",
      campus: l.campus || "",
      department: l.department || "",
      grade: l.grade || "",
      stage: stageLabels[l.stage] || l.stage || "",
      appointment: trTarihSaat(lastAppt),
      ai_summary: l.ai_summary || "",
      ai_score: l.ai_score ?? "",
      started_at: trTarihSaat(l.started_at),
    });
  }

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  const dosya = `gorusmeler_${etiket}.xlsx`.normalize("NFD").replace(/[^\w.-]/g, "");
  res.setHeader("Content-Disposition", `attachment; filename="${dosya}"`);
  await wb.xlsx.write(res);
  res.end();
});

// ============================================================
// HATIRLATMA OTOMASYONU
// ============================================================
// AI'ın son sorusuna/mesajına 2 saat boyunca cevap gelmezse, aynı soruyu
// farklı bir ifadeyle tekrar hatırlatır. 22:00-08:00 (Türkiye saati)
// arasında hatırlatma gönderilmez.

async function checkFollowUps() {
  const ayar = await ayarGetir();
  if (!ayar.takip_aktif || sessizSaatMi(ayar)) return;

  const cutoff = new Date(Date.now() - ayar.takip_gecikme_saat * 60 * 60 * 1000).toISOString();

  const { data: leads } = await supabase
    .from("leads").select("id, wa_id, ai_enabled, stage")
    .eq("ai_enabled", true)
    .eq("hatirlatma_kapali", false)
    .not("stage", "in", '("olumsuz","kayit")');

  for (const lead of leads || []) {
    const { data: msgs } = await supabase
      .from("messages").select("*").eq("lead_id", lead.id).order("created_at");
    if (!msgs || !msgs.length) continue;

    const lastMsg = msgs[msgs.length - 1];
    if (lastMsg.direction !== "out") continue;
    if (new Date(lastMsg.created_at) > new Date(cutoff)) continue;
    // WhatsApp serbest mesajı yalnızca velinin son mesajından sonraki 24 saat içinde
    // kabul eder; ayrıca taşınan eski görüşmelere toplu hatırlatma gitmesin diye
    // 22 saatten eski konuşmalar atlanır.
    if (new Date(lastMsg.created_at) < new Date(Date.now() - 22 * 60 * 60 * 1000)) continue;

    // Son veli mesajından sonra zaten 1 veya daha fazla "out" mesaj
    // gönderildiyse (ör. randevu hatırlatması), tekrar hatırlatma gönderme.
    let outCountSinceLastIn = 0;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].direction === "in") break;
      outCountSinceLastIn++;
    }
    if (outCountSinceLastIn >= 2) continue;
    if (lastMsg.follow_up_sent) continue;

    try {
      // Önce mevcut son mesajı işaretle — yeni mesaj eklenmesi başarısız olsa
      // bile bu mesaj bir daha hatırlatma tetiklemesin.
      const { error: flagErr } = await supabase
        .from("messages").update({ follow_up_sent: true }).eq("id", lastMsg.id);
      if (flagErr) { console.error("follow_up_sent işaretleme hatası:", lead.id, flagErr.message); continue; }

      const followUp = await generateFollowUp(msgs);

      await sendText(lead.wa_id, followUp);
      const { error: insErr } = await supabase.from("messages").insert({
        lead_id: lead.id, direction: "out", body: followUp, by_ai: true, follow_up_sent: true,
        hatirlatma_turu: "takip",
      });
      if (insErr) console.error("Hatırlatma mesajı kayıt hatası:", lead.id, insErr.message);
      await supabase.from("leads").update({ last_message_at: new Date().toISOString() }).eq("id", lead.id);
    } catch (e) {
      console.error("Hatırlatma gönderme hatası:", lead.id, e.message);
    }
  }
}

// Zamanlanmış işler (veliye otomatik mesaj gönderir). Taşıma sırasında eski
// sistemle birlikte çift mesaj gitmemesi için BACKGROUND_JOBS=off ile kapatılabilir.
const JOBS_ON = process.env.BACKGROUND_JOBS !== "off";
if (!JOBS_ON) console.warn("Zamanlanmış işler KAPALI (BACKGROUND_JOBS=off): hatırlatma mesajları gönderilmeyecek.");
if (JOBS_ON) setInterval(() => checkFollowUps().catch((e) => console.error("Hatırlatma işi hatası:", e.message)), 10 * 60 * 1000);

// ============================================================
// RANDEVU HATIRLATMA OTOMASYONU
// ============================================================
// Yarın için planlanmış, henüz hatırlatma gönderilmemiş randevular için
// veliye WhatsApp üzerinden hatırlatma mesajı gönderir.
const RANDEVU_SABLONU = process.env.RANDEVU_SABLONU || "randevu_hatirlatma";

async function checkAppointmentReminders() {
  const ayar = await ayarGetir();
  if (!ayar.randevu_aktif || sessizSaatMi(ayar)) return;

  const start = new Date(); start.setDate(start.getDate() + 1); start.setHours(0, 0, 0, 0);
  const end = new Date(start); end.setHours(23, 59, 59, 999);

  const { data: appts } = await supabase
    .from("appointments").select("*, leads(wa_id, parent_name, name, campus, hatirlatma_kapali)")
    .eq("reminder_sent", false)
    .gte("scheduled_at", start.toISOString()).lte("scheduled_at", end.toISOString());

  for (const appt of appts || []) {
    const lead = appt.leads;
    if (!lead?.wa_id || lead.hatirlatma_kapali) continue;

    const when = new Date(appt.scheduled_at);
    const saat = when.toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Istanbul" });
    const adSoyad = lead.parent_name || lead.name || "";

    // WhatsApp, velinin son mesajından 24 saat geçtiyse serbest metne izin vermez;
    // bu durumda Meta onaylı "randevu_hatirlatma" şablonu gönderilir.
    const { data: sonGelen } = await supabase
      .from("messages").select("created_at").eq("lead_id", appt.lead_id).eq("direction", "in")
      .order("created_at", { ascending: false }).limit(1);
    const sonGelenZaman = sonGelen?.[0]?.created_at ? new Date(sonGelen[0].created_at).getTime() : 0;
    const pencereAcik = Date.now() - sonGelenZaman < 23 * 3600 * 1000;
    if (!pencereAcik && kanalOf(lead.wa_id) !== "whatsapp") continue; // Instagram/Messenger'da şablon yok
    if (!pencereAcik) {
      const tarih = when.toLocaleDateString("tr-TR", { day: "numeric", month: "long", timeZone: "Europe/Istanbul" });
      const kampus = (lead.campus || "").trim() || "ilgili";
      const ad = adSoyad.trim() || "Sayın Velimiz";
      const govde = `Merhaba ${ad}, Topkapı Okulları ${kampus} kampüsündeki randevunuz ${tarih} saat ${saat}'te. ` +
        `Sizi bekliyoruz. Değişiklik için bu mesaja yanıt verebilirsiniz.`;
      try {
        const sonuc = await sendTemplate(lead.wa_id, RANDEVU_SABLONU, "tr", [ad, kampus, tarih, saat]);
        await supabase.from("messages").insert({
          lead_id: appt.lead_id, direction: "out", body: govde, by_ai: true,
          hatirlatma_turu: "randevu", wa_message_id: sonuc?.messages?.[0]?.id || null,
        });
        await supabase.from("appointments").update({ reminder_sent: true }).eq("id", appt.id);
      } catch (e) {
        console.error("Randevu hatırlatma şablonu gönderilemedi:", appt.id, e.message);
      }
      continue;
    }

    const fallbackText =
      `Sayın ${adSoyad}, yarın saat ${saat} için ${lead.campus || "kampüsümüzde"} ` +
      `planladığımız görüşme/ziyaret randevunuzu hatırlatmak isteriz. ` +
      `Bu saat sizin için hâlâ uygun mu?`;

    let text = fallbackText;
    try {
      const { data: msgs } = await supabase
        .from("messages").select("*").eq("lead_id", appt.lead_id).order("created_at");
      text = await generateAppointmentReminder(msgs || [], { adSoyad, campus: lead.campus, saat });
    } catch (e) {
      console.error("AI hatırlatma metni üretme hatası, şablon kullanılıyor:", appt.id, e.message);
    }

    try {
      await sendText(lead.wa_id, text);
      await supabase.from("messages").insert({
        lead_id: appt.lead_id, direction: "out", body: text, by_ai: true,
        hatirlatma_turu: "randevu",
      });
      await supabase.from("appointments").update({ reminder_sent: true }).eq("id", appt.id);
    } catch (e) {
      console.error("Randevu hatırlatma hatası:", appt.id, e.message);
    }
  }
}

if (JOBS_ON) setInterval(icerikYayiniTetikle, 5 * 60 * 1000);
if (JOBS_ON) setInterval(haftalikOzetTetikle, 60 * 60 * 1000);
if (JOBS_ON) setInterval(() => checkAppointmentReminders().catch((e) => console.error("Randevu hatırlatma işi hatası:", e.message)), 30 * 60 * 1000);

// ============================================================
// PANEL (statik dosyalar) — panel ve API aynı adresten sunulur
// ============================================================
const PANEL_DIST = process.env.PANEL_DIST || path.join(__dirname, "../../panel/dist");
if (fs.existsSync(path.join(PANEL_DIST, "index.html"))) {
  app.use(express.static(PANEL_DIST, { index: false, maxAge: "1h" }));
  app.get(/^\/(?!api\/|webhook|medya\/|health).*/, (_req, res) => {
    res.sendFile(path.join(PANEL_DIST, "index.html"));
  });
} else {
  console.warn(`Panel derlemesi bulunamadı (${PANEL_DIST}); yalnızca API çalışıyor.`);
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => console.log(`Backend çalışıyor: port ${PORT}`));
