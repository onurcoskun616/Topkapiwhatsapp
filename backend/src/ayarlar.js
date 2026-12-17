// WhatsApp ve OpenAI anahtarlarını CRM'den (Entegrasyonlar sayfası) okur.
//
// CRM_URL ve CRM_BOT_ANAHTARI tanımlıysa ayarlar açılışta ve her dakika
// CRM'in /api/ic/whatsapp-ayarlari/ ucundan çekilip process.env'e yazılır.
// Böylece whatsapp.js ve openai.js değişmeden yeni değerleri kullanır;
// CRM'de yapılan değişiklik en geç 1 dakikada bota yansır.
// CRM'e ulaşılamazsa son alınan değerlerle çalışmaya devam edilir.
// CRM tanımlı değilse yalnızca .env'deki değerler kullanılır.

const ESLEME = {
  whatsapp_token: "WHATSAPP_TOKEN",
  whatsapp_phone_number_id: "WHATSAPP_PHONE_NUMBER_ID",
  whatsapp_business_account_id: "WHATSAPP_BUSINESS_ACCOUNT_ID",
  facebook_sayfa_id: "FACEBOOK_SAYFA_ID",
  instagram_hesap_id: "INSTAGRAM_HESAP_ID",
  whatsapp_verify_token: "WHATSAPP_VERIFY_TOKEN",
  whatsapp_app_secret: "WHATSAPP_APP_SECRET",
  openai_api_key: "OPENAI_API_KEY",
  openai_model: "OPENAI_MODEL",
};

const CRM_URL = (process.env.CRM_URL || "").replace(/\/$/, "");
const CRM_BOT_ANAHTARI = process.env.CRM_BOT_ANAHTARI || "";

const durum = { kaynak: CRM_URL ? "crm" : "env", sonBasarili: null, sonHata: null, crmGuncelleme: null };

async function yukle() {
  const res = await fetch(`${CRM_URL}/api/ic/whatsapp-ayarlari/`, {
    headers: { "X-Bot-Anahtari": CRM_BOT_ANAHTARI },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`CRM yanıtı ${res.status}`);
  const veri = await res.json();

  const degisen = [];
  for (const [alan, envAdi] of Object.entries(ESLEME)) {
    const deger = veri[alan];
    if (deger && process.env[envAdi] !== deger) {
      process.env[envAdi] = deger;
      degisen.push(envAdi);
    }
  }
  if (degisen.length) console.log(`CRM ayarları alındı, güncellenen: ${degisen.join(", ")}`); // değerler asla yazılmaz
  durum.sonBasarili = new Date().toISOString();
  durum.crmGuncelleme = veri.guncelleme_tarihi || null;
  durum.sonHata = null;
}

async function guvenliYukle() {
  try {
    await yukle();
  } catch (e) {
    if (durum.sonHata !== e.message) console.error(`CRM ayarları alınamadı: ${e.message} (son değerlerle devam ediliyor)`);
    durum.sonHata = e.message;
  }
}

export function crmAyarlariAktifMi() {
  return Boolean(CRM_URL && CRM_BOT_ANAHTARI);
}

// Açılışta bir kez dener (3 deneme), sonra her dakika yeniler.
export async function ayarlariBaslat() {
  if (!crmAyarlariAktifMi()) return;
  for (let i = 0; i < 3; i++) {
    await guvenliYukle();
    if (durum.sonBasarili) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  setInterval(guvenliYukle, 60 * 1000).unref();
}

// /health için: yalnızca var/yok bilgisi, değerlerin kendisi asla.
export function ayarDurumu() {
  return {
    kaynak: durum.kaynak,
    whatsapp: Boolean(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID),
    imza_dogrulama: Boolean(process.env.WHATSAPP_APP_SECRET),
    openai: Boolean(process.env.OPENAI_API_KEY),
    crm_son_basarili: durum.sonBasarili,
    crm_hata: durum.sonHata,
  };
}
