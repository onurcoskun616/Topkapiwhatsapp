// Backend'e bağlanan fonksiyonlar.
// Panel, backend ile aynı adresten sunulur; bu yüzden VITE_API_URL normalde boştur.
// Lokal geliştirme veya Android uygulaması için panel/.env içinde tam adres verin:
//   VITE_API_URL=http://localhost:3000

const API = import.meta.env.VITE_API_URL ?? "";
const TOKEN_KEY = "topkapi_wa_token";

function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function safeSet(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} }

let token = safeGet(TOKEN_KEY);
let onUnauthorized = () => {};

export const auth = {
  get token() { return token; },
  setToken(t) { token = t; safeSet(TOKEN_KEY, t); },
  clear() { token = null; safeSet(TOKEN_KEY, null); },
  onUnauthorized(cb) { onUnauthorized = cb; },
  async login(email, password) {
    const res = await fetch(`${API}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Giriş başarısız (${res.status})`);
    auth.setToken(data.token);
    return data.operator;
  },
  me: () => j("/api/auth/me"),
};

function authHeaders() {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function handle(res) {
  if (res.status === 401) { auth.clear(); onUnauthorized(); }
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json();
}

async function j(path, opts = {}) {
  const res = await fetch(`${API}${path}`, {
    ...opts,
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  return handle(res);
}

const withToken = (url) => `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token || "")}`;

export const api = {
  // Otomatik hatırlatmalar
  getHatirlatmaAyar: () => j("/api/ayarlar/hatirlatma"),
  saveHatirlatmaAyar: (ayar) => j("/api/ayarlar/hatirlatma", { method: "PUT", body: ayar }),
  getHatirlatmalar: () => j("/api/hatirlatmalar"),
  getYorumlar: (durum) => j(`/api/yorumlar${durum ? `?durum=${durum}` : ""}`),
  yorumYanitla: (id, govde) => j(`/api/yorumlar/${id}/yanitla`, { method: "POST", body: govde }),
  yorumYoksay: (id) => j(`/api/yorumlar/${id}/yoksay`, { method: "POST" }),
  getYorumAyar: () => j("/api/ayarlar/yorum"),
  saveYorumAyar: (ayar) => j("/api/ayarlar/yorum", { method: "PUT", body: ayar }),
  listLeads: (params = {}) => {
    const q = new URLSearchParams(params).toString();
    return j(`/api/leads${q ? "?" + q : ""}`);
  },
  getLead: (id) => j(`/api/leads/${id}`),
  operators: () => j("/api/operators"),
  updateLead: (id, patch) => j(`/api/leads/${id}`, { method: "PATCH", body: patch }),
  send: (id, text, byAI = false) => j(`/api/leads/${id}/send`, { method: "POST", body: { text, byAI } }),
  sendMedia: (id, media) => j(`/api/leads/${id}/send`, { method: "POST", body: { media } }),
  analyze: (id) => j(`/api/leads/${id}/analyze`, { method: "POST" }),
  reply: (id) => j(`/api/leads/${id}/reply`, { method: "POST" }),
  setAppointment: (id, scheduled_at) => j(`/api/leads/${id}/appointment`, { method: "PUT", body: { scheduled_at } }),
  pendingAppointments: () => j(`/api/appointments/pending`),
  confirmAppointment: (id) => j(`/api/appointments/${id}/confirm`, { method: "PATCH" }),
  templates: () => j(`/api/templates`),
  createTemplate: (data) => j(`/api/templates`, { method: "POST", body: data }),
  deleteTemplate: (id) => j(`/api/templates/${id}`, { method: "DELETE" }),
  media: () => j(`/api/media`),
  createMedia: (data) => j(`/api/media`, { method: "POST", body: data }),
  uploadMedia: async ({ file, name, type }) => {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("name", name);
    fd.append("type", type);
    const res = await fetch(`${API}/api/media/upload`, { method: "POST", body: fd, headers: authHeaders() });
    return handle(res);
  },
  deleteMedia: (id) => j(`/api/media/${id}`, { method: "DELETE" }),
  reports: (period) => j(`/api/reports?period=${period}`),
  exportLeadsUrl: ({ from, to, period }) => {
    const q = new URLSearchParams();
    if (from) q.set("from", from);
    if (to) q.set("to", to);
    if (!from && !to && period) q.set("period", period);
    return withToken(`${API}/api/export/leads?${q.toString()}`);
  },
  feedback: (id, original, edited) => j(`/api/leads/${id}/feedback`, { method: "POST", body: { original, edited } }),
  mediaProxyUrl: (mediaId) => withToken(`${API}/api/media-proxy/${mediaId}`),
};
