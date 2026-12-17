import OpenAI from "openai";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Anahtar ve model CRM'den çalışma sırasında değişebildiği için her çağrıda okunur.
let _openai = null;
let _openaiKey = null;
function getClient() {
  const key = process.env.OPENAI_API_KEY || "placeholder";
  if (!_openai || key !== _openaiKey) {
    _openai = new OpenAI({ apiKey: key });
    _openaiKey = key;
  }
  return _openai;
}
const model = () => process.env.OPENAI_MODEL || "gpt-4o-mini";

let SYSTEM_PROMPT = "";
try {
  SYSTEM_PROMPT = fs.readFileSync(path.join(__dirname, "../prompts/system-prompt.md"), "utf-8");
} catch {
  SYSTEM_PROMPT = "Sen Topkapı Mesleki ve Teknik Anadolu Lisesi için kayıt danışmanısın. Velilere Türkçe, kısa ve yardımsever cevaplar ver.";
}

// Görüşmeyi mesaj dizisine çevir
function toTranscript(messages) {
  return messages
    .map((m) => `${m.direction === "in" ? "Veli" : "Operatör"}: ${m.body}`)
    .join("\n");
}

// 1) ANALİZ — görüşmeden JSON çıkar (department, grade, stage, score, summary, next)
export async function analyzeConversation(messages) {
  const transcript = toTranscript(messages);
  const completion = await getClient().chat.completions.create({
    model: model(),
    temperature: 0.2,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content:
          `Aşağıdaki görüşmeyi analiz et ve SADECE şu alanlarla JSON döndür:\n` +
          `department (Otomotiv|Makine|Mekatronik|Elektrik-Elektronik|Kimya|Biyomedikal|İnşaat veya ""),\n` +
          `grade ("9. Sınıf".."12. Sınıf" veya "" — SADECE veli YENİ DÖNEMDE öğrencinin gideceği sınıfı NET ve teyitli olarak söylediyse doldur; "8'e/9'a gidiyor" gibi mevcut sınıf bilgisi teyit edilmeden yazma, tahmin etme),\n` +
          `parent_name (velinin adı soyadı, görüşmede açıkça verildiyse, yoksa ""),\n` +
          `student_name (öğrencinin adı soyadı, görüşmede açıkça verildiyse, yoksa ""),\n` +
          `district (velinin oturduğu ilçe, açıkça verildiyse, yoksa ""),\n` +
          `campus (Kampüs-İlçe Eşleştirmesi tablosuna göre ilçeden belirlenen kampüs: İkitelli OSB|İstanbul OSB|Esenyurt|Kıraç|Çorlu veya ""),\n` +
          `appointment_date (randevu için kesin gün/saat netleştiyse ISO 8601 formatında "YYYY-MM-DDTHH:mm:00", yoksa ""),\n` +
          `stage (yeni|olumlu|olumsuz|randevu|kayit),\n` +
          `score (0-100 kayıt eğilimi),\n` +
          `summary (kısa Türkçe özet),\n` +
          `next (operatöre sonraki adım önerisi),\n` +
          `phone (velinin görüşmede yazdığı cep telefonu numarası, sadece rakamlar; yoksa ""),\n` +
          `handover (görüşmenin bir yetkiliye devredilmesi gerekiyorsa sebebi: ucret = kıyafet/yemek tutarı, ödeme, pazarlık gibi parasal konu | sikayet = şikâyet/itiraz | insan_talebi = veli bir yetkiliyle/insanla görüşmek istedi | hassas = sağlık, rehberlik, aile, hukuki/disiplin konusu | nakil = başka okuldan nakil talebi; gerekmiyorsa "").\n\n` +
          `Bugünün tarihi: ${new Date().toISOString().slice(0, 10)}\n\n` +
          `Görüşme:\n${transcript}`,
      },
    ],
  });
  try {
    return JSON.parse(completion.choices[0].message.content);
  } catch {
    return null;
  }
}

// 1.5) HATIRLATMA — veli son soruya cevap vermediyse, soruyu farklı bir
// şekilde tekrar hatırlat
// YORUM DEĞERLENDİRME — Instagram/Facebook gönderi yorumu için tür + iki yanıt taslağı
export async function yorumDegerlendir(metin, kanal) {
  const completion = await getClient().chat.completions.create({
    model: model(),
    temperature: 0.3,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content:
          `Okulun ${kanal === "instagram" ? "Instagram" : "Facebook"} gönderisine şu yorum yazıldı:\n"""${metin}"""\n\n` +
          `SADECE şu alanlarla JSON döndür:\n` +
          `tur: soru (bölüm, kayıt, kampüs, servis vb. bilgi soruyor) | ilgi (ilgilendiğini belirtiyor, "bilgi", "fiyat", etiketleme vb.) | ` +
          `ovgu (teşekkür, tebrik, beğeni) | sikayet (şikâyet, sorun bildirimi) | olumsuz (eleştiri, tartışma) | spam (reklam, bot, alakasız) | diger\n` +
          `herkese_yanit: yorumun altına yazılacak HERKESE AÇIK yanıt. En fazla 2 kısa cümle, samimi ve kurumsal. ` +
          `Kişisel bilgi, ücret, tutar, kesin söz ASLA yazma. soru/ilgi ise "Detaylı bilgiyi size mesaj olarak ilettik" gibi DM'e yönlendir. ` +
          `ovgu ise kısa teşekkür. sikayet/olumsuz ise yalnızca "Yaşadığınız durumu konuşmak için size mesajla ulaşabilir miyiz?" tarzı sakin bir yanıt öner. spam ise "".\n` +
          `ozel_yanit: soru/ilgi ise yorumu yazana DM olarak gönderilecek ilk mesaj: kısa selam, sorusuna kısa cevap (bilgi tabanına uy), ` +
          `ve kayıt danışmanımızın arayabilmesi için telefon numarası rica et. Diğer türlerde "".`,
      },
    ],
  });
  return JSON.parse(completion.choices[0].message.content || "{}");
}

export async function generateFollowUp(messages) {
  const history = messages.map((m) => ({
    role: m.direction === "in" ? "user" : "assistant",
    content: m.body,
  }));
  const completion = await getClient().chat.completions.create({
    model: model(),
    temperature: 0.6,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      ...history,
      {
        role: "system",
        content:
          "Veli, en son sorduğun soruya/verdiğin bilgiye henüz cevap vermedi. " +
          "Aynı konuyu, farklı ve kısa bir ifadeyle, nazikçe tekrar hatırlat " +
          "(aynı cümleleri tekrarlama). Sadece veliye gönderilecek hatırlatma " +
          "mesajını yaz.",
      },
    ],
  });
  return completion.choices[0].message.content;
}

// 1.6) RANDEVU HATIRLATMASI — yarınki randevu için, görüşme geçmişine uygun
// samimi ve kısa bir hatırlatma mesajı üret (klişe/şablon tekrarından kaçın)
export async function generateAppointmentReminder(messages, { adSoyad, campus, saat }) {
  const history = messages.map((m) => ({
    role: m.direction === "in" ? "user" : "assistant",
    content: m.body,
  }));
  const completion = await getClient().chat.completions.create({
    model: model(),
    temperature: 0.7,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      ...history,
      {
        role: "system",
        content:
          `Veli ${adSoyad ? `(${adSoyad}) ` : ""}ile yarın saat ${saat} için ` +
          `${campus || "kampüsümüzde"} bir görüşme/ziyaret randevusu planlandı. ` +
          "Veliye bu randevuyu hatırlatan, sıcak ve kısa (1-2 cümle) bir mesaj " +
          "yaz; bu saatin hâlâ uygun olup olmadığını sor. Önceki mesajlardakiyle " +
          "aynı kalıbı/cümleleri tekrarlama, her seferinde farklı bir ifade kullan. " +
          "Sadece veliye gönderilecek mesajı yaz.",
      },
    ],
  });
  return completion.choices[0].message.content;
}

// 2) YANIT — veliye okul danışmanı kimliğiyle cevap üret
export async function generateReply(messages, ekNot = "") {
  const history = messages.map((m) => ({
    role: m.direction === "in" ? "user" : "assistant",
    content: m.body,
  }));
  const completion = await getClient().chat.completions.create({
    model: model(),
    temperature: 0.5,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      ...(ekNot ? [{ role: "system", content: ekNot }] : []),
      ...history,
    ],
  });
  return completion.choices[0].message.content;
}
