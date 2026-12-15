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

```bash
cd /opt/topkapi-whatsapp/deploy
cp .env.example .env
echo "AUTH_SECRET için: $(openssl rand -hex 32)"
nano .env
```

- `PUBLIC_URL` → `https://<ADRES>`
- `AUTH_SECRET` → yukarıda üretilen değer
- `DATABASE_URL` → `SIFRE` yerine 2. adımdaki şifre
- `WHATSAPP_*`, `OPENAI_*` → **Railway → servis → Variables** sekmesindeki değerlerin aynısı
- `WHATSAPP_APP_SECRET` → Meta uygulaması → **Ayarlar → Temel → App Secret** (zorunlu; boşsa sistem başlamaz)
- `BACKGROUND_JOBS=off` olarak **kalsın** (8. adımda açılacak)

Kaydet: `Ctrl+O`, `Enter`, `Ctrl+X`. Dosyayı yalnızca root okusun: `chmod 600 .env`

## 4. Sistemi başlat

```bash
cd /opt/topkapi-whatsapp/deploy
docker compose up -d --build
docker logs --tail 20 topkapi-whatsapp
```

Logda `Backend çalışıyor: port 3000` ve `Zamanlanmış işler KAPALI` görünmeli.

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

Kontrol: `curl -s https://<ADRES>/health` → `{"ok":true,"db":true,...}`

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
   - Verify token: `.env`'deki `WHATSAPP_VERIFY_TOKEN` ile aynı → **Verify and save**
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
