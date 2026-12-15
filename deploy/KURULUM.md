# VPS'e Taşıma Rehberi (Railway + Vercel + Supabase → kendi sunucumuz)

Bu rehber WhatsApp Merkezi'ni (bot + panel) okulun VPS'ine taşır. Adımlar
sırayla uygulanır; **8. adıma kadar mevcut sistem (Railway) çalışmaya devam eder**,
veliler hiçbir kesinti yaşamaz.

| Bileşen | Önce | Sonra |
|---|---|---|
| Backend (bot) | Railway | `topkapi-whatsapp` container'ı |
| Panel | Vercel | Aynı container, aynı adres |
| Veritabanı | Supabase | Sunucudaki PostgreSQL → `topkapi_whatsapp` veritabanı |
| Medya dosyaları | Supabase Storage | `topkapi-whatsapp-medya` Docker volume'u |

> Komutlarda `<ADRES>` gördüğün yere **`chat.topkapiokullari.com`** yaz.
>
> **DNS ön koşulu:** `chat` için `167.233.141.20` adresine giden bir **A kaydı**
> oluştur. Cloudflare kullanılıyorsa kaydın **proxy'si kapalı (gri bulut, "DNS only")**
> olsun; Caddy SSL sertifikasını kendisi alır. Kontrol:
> `dig +short chat.topkapiokullari.com` → `167.233.141.20`

---

## 1. Kodu sunucuya al

Repo gizli (private) olacağı için sunucuya yalnızca okuma yetkili bir anahtar tanımlıyoruz:

```bash
ssh-keygen -t ed25519 -f /root/.ssh/topkapi_wa -N "" -C "vps-topkapi-whatsapp"
cat /root/.ssh/topkapi_wa.pub
```

Çıkan satırı kopyala → GitHub → repo → **Settings → Deploy keys → Add deploy key**
(başlık: `VPS`, "Allow write access" **işaretsiz**). Sonra:

```bash
cd /opt
GIT_SSH_COMMAND="ssh -i /root/.ssh/topkapi_wa -o StrictHostKeyChecking=accept-new" \
  git clone -b vps-tasima git@github.com:onurcoskun616/Topkapiwhatsapp.git topkapi-whatsapp
cd /opt/topkapi-whatsapp
git config core.sshCommand "ssh -i /root/.ssh/topkapi_wa"
```

## 2. Veritabanını oluştur

```bash
WA_DB_PW=$(openssl rand -hex 16); echo "Veritabanı şifresi: $WA_DB_PW"
docker exec -i topkapi-qr-db-1 sh -c 'psql -U "$POSTGRES_USER" -d postgres' <<SQL
CREATE USER whatsapp_user WITH PASSWORD '$WA_DB_PW';
CREATE DATABASE topkapi_whatsapp OWNER whatsapp_user;
SQL
docker exec -i topkapi-qr-db-1 psql -U whatsapp_user -d topkapi_whatsapp < /opt/topkapi-whatsapp/db/schema-vps.sql
```

Ekrandaki şifreyi bir sonraki adımda `.env` dosyasına yazacaksın.

## 3. Ayar dosyasını doldur

Veritabanı şifresi ve oturum anahtarı ekrana yazdırılmadan dosyaya konur:

```bash
WA_DB_PW=$(openssl rand -hex 16)
docker exec -i topkapi-qr-db-1 sh -c 'psql -U "$POSTGRES_USER" -d postgres' <<SQL
ALTER USER whatsapp_user WITH PASSWORD '$WA_DB_PW';
SQL
cd /opt/topkapi-whatsapp/deploy && cp .env.example .env && chmod 600 .env
sed -i "s|SIFRE|$WA_DB_PW|; s|^AUTH_SECRET=.*|AUTH_SECRET=$(openssl rand -hex 32)|" .env
unset WA_DB_PW
```

**WhatsApp ve OpenAI anahtarları CRM'den girilir** (sunucuya yazılmaz):

1. CRM → **Entegrasyonlar** → **WhatsApp Merkezi (Bot) Bağlantı Ayarları** kartı
   (yalnızca müdür ve sistem yöneticisi görür). Railway → servis → **Variables**
   sekmesindeki değerleri ve Meta → **App settings → Basic → App secret** değerini gir → **Kaydet**.
2. Aynı kartta **Bot Bağlantı Anahtarı → Anahtar Oluştur**. Anahtar bir kez gösterilir.
3. Sunucuda CRM adresini ve bu anahtarı ayar dosyasına gir (anahtar ekranda görünmez):

```bash
cd /opt/topkapi-whatsapp/deploy
CRM_DOMAIN=$(docker exec topkapi-qr-caddy-1 printenv CRM_DOMAIN); echo "CRM adresi: https://$CRM_DOMAIN"
sed -i "s|^CRM_URL=.*|CRM_URL=https://$CRM_DOMAIN|" .env
read -rs -p "Bot bağlantı anahtarı: " K; echo
grep -v "^CRM_BOT_ANAHTARI=" .env > .env.tmp && printf 'CRM_BOT_ANAHTARI=%s\n' "$K" >> .env.tmp && mv .env.tmp .env && chmod 600 .env; unset K
grep -E "^(PUBLIC_URL|CRM_URL|CRM_BOT_ANAHTARI|AUTH_SECRET|BACKGROUND_JOBS)=" .env | sed -E 's/^(CRM_BOT_ANAHTARI|AUTH_SECRET)=.+/\1=(dolu)/'
```

`BACKGROUND_JOBS=off` olarak **kalsın** (8. adımda açılacak).

## 4. Sistemi başlat

```bash
cd /opt/topkapi-whatsapp/deploy
docker compose up -d --build
docker logs --tail 20 topkapi-whatsapp
```

Logda şunlar görünmeli: `CRM ayarları alındı, güncellenen: WHATSAPP_TOKEN, ...`,
`Zamanlanmış işler KAPALI` ve `Backend çalışıyor: port 3000`.

## 5. Caddy'ye adresi ekle

Caddyfile'ın sunucudaki yerini bul:

```bash
docker inspect topkapi-qr-caddy-1 --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{println}}{{end}}' | grep -i caddyfile
```

Çıkan dosyanın sonuna bloğu ekle (`<CADDYFILE>` yerine bulunan yolu, `<ADRES>` yerine adresi yaz):

```bash
cp <CADDYFILE> <CADDYFILE>.yedek
cat >> <CADDYFILE> <<'EOF'

# WhatsApp Merkezi (bot + panel) — topkapi-whatsapp container'ı
<ADRES> {
	import security_headers
	encode gzip
	request_body {
		max_size 30MB
	}
	reverse_proxy topkapi-whatsapp:3000
}
EOF
docker exec topkapi-qr-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile \
  && docker exec topkapi-qr-caddy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
```

Kontrol: `curl -s https://<ADRES>/health` → `"ok":true,"db":true` ve `"ayarlar"` altında
`"whatsapp":true,"imza_dogrulama":true,"openai":true` (değerler değil, yalnızca var/yok bilgisi).

## 6. Supabase verisini kopyala

Supabase → proje → **Connect** → **Session pooler** bağlantı adresini kopyala
(şifreli tam adres). Adresi sohbete veya bir dosyaya yazma; komut sorduğunda yapıştır:

```bash
read -s -p "Supabase bağlantı adresi: " SRC; echo
docker run --rm -e SRC="$SRC" postgres:17-alpine sh -c 'pg_dump "$SRC" \
  --data-only --column-inserts --on-conflict-do-nothing --no-owner --no-privileges \
  -t public.operators -t public.leads -t public.messages -t public.appointments \
  -t public.status_log -t public.templates -t public.media -t public.ai_feedback' > /root/supabase_veri.sql
unset SRC
docker exec -i topkapi-qr-db-1 psql -q -U whatsapp_user -d topkapi_whatsapp < /root/supabase_veri.sql 2>&1 | grep -v transaction_timeout | head -20
```

Satır sayılarını kontrol et:

```bash
docker exec topkapi-qr-db-1 psql -U whatsapp_user -d topkapi_whatsapp -c "
SELECT 'leads' t, count(*) FROM leads UNION ALL SELECT 'messages', count(*) FROM messages
UNION ALL SELECT 'appointments', count(*) FROM appointments UNION ALL SELECT 'operators', count(*) FROM operators
UNION ALL SELECT 'templates', count(*) FROM templates UNION ALL SELECT 'media', count(*) FROM media;"
```

Medya dosyalarını taşı (önce sadece listeler, sonra uygular):

```bash
docker exec topkapi-whatsapp node scripts/medya-tasi.js
docker exec topkapi-whatsapp node scripts/medya-tasi.js --uygula
```

## 7. Operatör hesapları ve panel testi

```bash
docker exec topkapi-whatsapp node scripts/operator.js liste
docker exec topkapi-whatsapp node scripts/operator.js ekle onur@ornek.com "Onur Coşkun" admin
```

Ekrana yazılan şifreyle `https://<ADRES>` adresinden giriş yap. Görüşmeler,
mesajlar, raporlar ve Excel indirme eski panelle aynı görünmeli.

> Bu aşamada yeni panelden veliye **mesaj gönderme**; gerçek WhatsApp mesajı gider.
> Webhook hâlâ Railway'de olduğu için yeni gelen mesajlar burada görünmez.

Diğer operatörler için `ekle` komutunu tekrarla. Supabase'den gelen operatör
kayıtlarına şifre vermek için: `node scripts/operator.js sifre <e-posta>`.
Kullanılmayan hesabı kapatmak için: `node scripts/operator.js pasif <e-posta>`.

## 8. Geçiş (webhook'u çevirme) — 5 dakika

Sakin bir saatte, sırayla:

1. **Meta** → developers.facebook.com → uygulama → **WhatsApp → Configuration → Webhook → Edit**
   - Callback URL: `https://<ADRES>/webhook`
   - Verify token: CRM'deki kartta girilen **Webhook Verify Token** ile aynı → **Verify and save**
2. **Railway** → servis → **Settings → Remove / Stop deployment** (eski sistemin
   hatırlatma mesajı göndermeye devam etmemesi için şart).
3. Aradaki birkaç dakikada eski sisteme düşen mesajları al: **6. adımdaki
   `pg_dump` ve `psql` komutlarını aynen tekrar çalıştır** (var olan kayıtlar atlanır,
   yalnızca yeniler eklenir).
4. Zamanlanmış işleri aç:
   ```bash
   cd /opt/topkapi-whatsapp/deploy
   sed -i 's/^BACKGROUND_JOBS=off/BACKGROUND_JOBS=on/' .env
   docker compose up -d
   ```
5. Kendi telefonundan okulun WhatsApp numarasına yaz → yeni panelde görünmeli,
   bot yanıt vermeli. Log: `docker logs -f topkapi-whatsapp`

**Geri dönüş gerekirse:** Meta'da Callback URL'yi eski Railway adresine çevir ve
Railway'i tekrar başlat.

## 9. Kapanış (1–2 gün sorunsuz çalıştıktan sonra)

- Supabase → **Database → Backups** bölümünden son yedeği indir, sonra projeyi duraklat.
- Railway servisini ve Vercel projesini sil.
- Android uygulaması kullanılıyorsa `panel/.env` içinde `VITE_API_URL=https://<ADRES>`
  yazıp `npm run android:apk` ile yeniden derle.
- GitHub → repo → **Settings → Change visibility → Private**.

## Güncelleme (ileride kod değişince)

```bash
cd /opt/topkapi-whatsapp && git pull && cd deploy && docker compose up -d --build
```

## Yedekleme

```bash
docker exec topkapi-qr-db-1 pg_dump -U whatsapp_user -Fc topkapi_whatsapp > /root/yedek_whatsapp_$(date +%F).dump
```
