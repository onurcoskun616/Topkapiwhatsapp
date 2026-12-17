// Instagram DM ve Facebook Messenger kanalı.
//
// Görüşmeler mevcut "leads" tablosunda tutulur; konuşma anahtarı (wa_id)
// kanala göre öneklenir:  WhatsApp → "905xxxxxxxxx", Instagram → "ig:<IGSID>",
// Messenger → "fb:<PSID>". Böylece panel, rapor, hatırlatma ve CRM senkronu
// tüm kanallarda aynı akışla çalışır; gönderim bu modülde kanala göre yönlenir.
//
// Erişim: CRM'de girilen Meta erişim anahtarı (sistem kullanıcısı) ile sayfanın
// erişim anahtarı alınır; gönderimler sayfa anahtarıyla /me/messages ucuna yapılır.

import * as wa from "./whatsapp.js";

const API = process.env.META_GRAPH_URL || "https://graph.facebook.com/v21.0";

export function kanalOf(waId) {
  const id = String(waId || "");
  if (id.startsWith("ig:")) return "instagram";
  if (id.startsWith("fb:")) return "facebook";
  return "whatsapp";
}
const kisiId = (waId) => String(waId).slice(3);

export const sosyalAyarliMi = () => Boolean(process.env.FACEBOOK_SAYFA_ID && process.env.WHATSAPP_TOKEN);

// ---- Sayfa erişim anahtarı (1 saat önbellek; anahtar/sayfa değişince yenilenir) ----
let sayfaAnahtari = null;
async function sayfaAnahtariAl() {
  const anahtar = `${process.env.FACEBOOK_SAYFA_ID}|${process.env.WHATSAPP_TOKEN}`;
  if (sayfaAnahtari && sayfaAnahtari.anahtar === anahtar && sayfaAnahtari.bitis > Date.now()) {
    return sayfaAnahtari.token;
  }
  if (!sosyalAyarliMi()) throw new Error("Facebook Sayfa ID CRM'de girilmemiş.");
  const res = await fetch(
    `${API}/${process.env.FACEBOOK_SAYFA_ID}?fields=access_token`,
    { headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` }, signal: AbortSignal.timeout(15000) }
  );
  const veri = await res.json().catch(() => ({}));
  if (!res.ok || !veri.access_token) {
    throw new Error(`Sayfa erişim anahtarı alınamadı: ${res.status} ${veri.error?.message || ""}`);
  }
  sayfaAnahtari = { anahtar, token: veri.access_token, bitis: Date.now() + 3600 * 1000 };
  return veri.access_token;
}

export { sayfaIstek as sayfaIstekAc };

async function sayfaIstek(yol, { method = "GET", body } = {}) {
  const token = await sayfaAnahtariAl();
  const res = await fetch(`${API}${yol}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const veri = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Meta ${res.status}: ${veri.error?.message || res.statusText}`);
  return veri;
}

// Instagram 1000, Messenger 2000 karakter sınırı → uzun yanıtları paragraf/cümle sınırından böl
function parcala(metin, sinir) {
  const parcalar = [];
  let kalan = String(metin || "").trim();
  while (kalan.length > sinir) {
    let kes = kalan.lastIndexOf("\n", sinir);
    if (kes < sinir * 0.5) kes = kalan.lastIndexOf(". ", sinir) + 1;
    if (kes < sinir * 0.5) kes = sinir;
    parcalar.push(kalan.slice(0, kes).trim());
    kalan = kalan.slice(kes).trim();
  }
  if (kalan) parcalar.push(kalan);
  return parcalar;
}

async function sosyalMetin(waId, text) {
  const sinir = kanalOf(waId) === "instagram" ? 1000 : 2000;
  let son = null;
  for (const parca of parcala(text, sinir)) {
    son = await sayfaIstek("/me/messages", {
      method: "POST",
      body: { recipient: { id: kisiId(waId) }, messaging_type: "RESPONSE", message: { text: parca } },
    });
  }
  return { messages: [{ id: son?.message_id || null }] };
}

async function sosyalMedya(waId, type, link, caption) {
  const tur = { image: "image", video: "video", document: "file" }[type] || "file";
  const sonuc = await sayfaIstek("/me/messages", {
    method: "POST",
    body: {
      recipient: { id: kisiId(waId) },
      messaging_type: "RESPONSE",
      message: { attachment: { type: tur, payload: { url: link, is_reusable: true } } },
    },
  });
  if (caption) await sosyalMetin(waId, caption);
  return { messages: [{ id: sonuc.message_id || null }] };
}

// ---- Kanaldan bağımsız gönderim (server.js bunları kullanır) ----
export function sendText(waId, text) {
  return kanalOf(waId) === "whatsapp" ? wa.sendText(waId, text) : sosyalMetin(waId, text);
}
export function sendMedia(waId, type, link, caption) {
  return kanalOf(waId) === "whatsapp" ? wa.sendMedia(waId, type, link, caption) : sosyalMedya(waId, type, link, caption);
}
export async function yaziyorGoster(msg) {
  if (kanalOf(msg.waId) === "whatsapp") {
    if (msg.waMessageId) await wa.sendTypingIndicator(msg.waMessageId);
    return;
  }
  await sayfaIstek("/me/messages", {
    method: "POST",
    body: { recipient: { id: kisiId(msg.waId) }, sender_action: "typing_on" },
  });
}

// Profil adı (Instagram: ad/kullanıcı adı, Messenger: ad soyad). Alınamazsa null.
export async function profilAdi(waId) {
  try {
    if (kanalOf(waId) === "instagram") {
      const p = await sayfaIstek(`/${kisiId(waId)}?fields=name,username`);
      return p.name || (p.username ? `@${p.username}` : null);
    }
    const p = await sayfaIstek(`/${kisiId(waId)}?fields=first_name,last_name`);
    return [p.first_name, p.last_name].filter(Boolean).join(" ") || null;
  } catch (e) {
    console.warn("Profil adı alınamadı:", e.message);
    return null;
  }
}

// Sayfayı uygulamanın webhook'una abone et (Messenger + sayfaya bağlı Instagram DM'leri)
let aboneSayfa = null;
export async function sayfayiAboneEt() {
  if (!sosyalAyarliMi() || aboneSayfa === process.env.FACEBOOK_SAYFA_ID) return;
  try {
    await sayfaIstek(
      `/${process.env.FACEBOOK_SAYFA_ID}/subscribed_apps?subscribed_fields=messages,messaging_postbacks,message_echoes,feed`,
      { method: "POST" }
    );
    aboneSayfa = process.env.FACEBOOK_SAYFA_ID;
    console.log("Facebook sayfası webhook'a abone edildi.");
  } catch (e) {
    console.error("Sayfa webhook aboneliği başarısız:", e.message);
  }
}

// ---- Gelen webhook (object: "page" | "instagram") → normalize mesaj listesi ----
export function parseSosyal(body) {
  if (body?.object !== "page" && body?.object !== "instagram") return [];
  const onek = body.object === "instagram" ? "ig:" : "fb:";
  const benimIdlerim = new Set(
    [process.env.FACEBOOK_SAYFA_ID, process.env.INSTAGRAM_HESAP_ID].filter(Boolean).map(String)
  );
  const sonuc = [];
  for (const entry of body.entry || []) {
    for (const ev of entry.messaging || []) {
      const m = ev.message;
      if (!m || m.is_deleted || m.is_unsupported) continue;
      const echo = Boolean(m.is_echo) || benimIdlerim.has(String(ev.sender?.id));
      const karsiTaraf = echo ? ev.recipient?.id : ev.sender?.id;
      if (!karsiTaraf) continue;
      const ek = m.attachments?.[0];
      const tur = ek ? ({ image: "image", video: "video", file: "document", audio: "audio" }[ek.type] || "text") : "text";
      let text = m.text || "";
      if (!text && ek) {
        text = ek.type === "story_mention" ? "[Hikâyesinde bizi etiketledi]"
          : ek.type === "share" || ek.type === "ig_reel" ? "[Bir gönderi paylaştı]"
          : `[${ { image: "Fotoğraf", video: "Video", file: "Dosya", audio: "Ses kaydı" }[ek.type] || "Ek"} gönderdi]`;
      }
      if (m.reply_to?.story) text = `(Hikâyenize yanıt) ${text}`;
      sonuc.push({
        kanal: body.object === "instagram" ? "instagram" : "facebook",
        waId: onek + karsiTaraf,
        name: null,
        waMessageId: m.mid,
        type: tur,
        text,
        mediaUrl: ek?.payload?.url || null,
        echo,
        referral: m.referral || ev.referral || null,
      });
    }
  }
  return sonuc;
}
