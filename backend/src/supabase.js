// Geriye dönük uyumluluk: server.js "supabase" adıyla içe aktarıyor.
// Artık Supabase değil, kendi sunucumuzdaki PostgreSQL kullanılıyor (bkz. db.js).
export { db as supabase } from "./db.js";
