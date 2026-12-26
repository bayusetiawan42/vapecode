# OpenHop — In Memoriam

*Sebuah memo peringatan atas hibernasi mekanisme OpenHop di Vapecode.*

> Ia lahir dari satu premis sederhana: kuota gratis mengikuti alamat IP,
> jadi alamat IP yang baru berarti kuota yang baru. Premis itu sudah tidak
> berlaku. OpenHop tidak dihapus — ia ditidurkan, dengan sensor menyala
> di sisinya, siap dibangunkan lagi bila upstream berubah pikiran.

## Apa itu OpenHop

OpenHop adalah gateway egress lokal Vapecode yang memutar alamat IP keluar
(`src/services/openhop/`, ~8.800 baris sumber + ~3.400 baris tes):

- **Rotasi WARP** — hop `warp-cli` untuk berganti blok /64, lengkap dengan
  pool penambangan egress (`pool.ts`), perbaikan koneksi, dan lease rotasi
  lintas-proses lewat broker (`broker.ts`).
- **Rotasi Tor** — `SIGNAL NEWNYM` ke Tor lokal, rantai restart terkelola,
  dan (sejak 0.5.21) auto-download Tor Expert Bundle ter-pin SHA256
  (`torManager.ts`) seperti referensi OpenHop asli.
- **Turbo Mode** — rotasi tanpa batas: 429 disembunyikan, budget tumbuh per
  rotasi, fetch tidak pernah menyerah selain abort pengguna. Inilah jantung
  janji "unlimited coding" Vapecode.
- **Mesin pendukung** — predictive standby pre-rotasi, telemetri per-blok,
  pacing token-bucket, safety-net Tor dengan miner latar yang berburu blok
  segar terus-menerus, dan panel `/openhop` dengan maskot ClawdPressure.

Semua itu hanya menyentuh satu pintu: `transport.ts:13` —
`free && freeEligible` masuk `openHopFetch`, sisanya `fetch` biasa.

## Kenapa ia mati

OpenHop tidak mati karena kodenya rusak. Ia mati karena premis bisnisnya
dicabut dari atas:

1. **Upstream mengetatkan gate, bukan melonggarkan.** Maintainer OpenCode
   menyatakan eksplisit: *"Free models only work inside OpenCode. Other
   clients, proxies and direct API calls can't use them. Use a paid model
   or Go instead."* (anomalyco/opencode#59387). Penolakannya nyata dan
   berlapis: `403 FreeTierError`, `426` versi klien minimum, fingerprint
   klien resmi (stack TLS, pasangan header sesi, trace headers, teks
   harness + manifest tool). Ekosistem proxy pihak ketiga pun sudah mundur
   teratur: *"Don't rotate/abuse IPs."*
2. **Kuota per-IP memang desain yang dibenci penggunanya sendiri.** Semua
   keluhan soal IP bersama — request pertama langsung kena limit di IP
   CGNAT/kantor/proxy (#60991, #59257), proposal per-akun (#59781),
   dokumentasi akuntansi (#57540) — ditutup sebagai duplikat ke satu
   thread, tanpa janji migrasi. Yang bergerak justru ke arah sebaliknya:
   Go resmi berbasis akun (shared allowance 5 jam/mingguan/bulanan).
3. **Akibatnya, nilai rotasi menyusut.** Bila kuota menempel akun/device,
   memutar IP tidak menghasilkan apa-apa lagi — hanya membakar waktu,
   memalu upstream, dan menggantung fetch. Referensi OpenHop asli bahkan
   lebih telanjang: premis per-/64 tertulis eksplisit di `zen_guard.py:1`,
   lengkap dengan ledger blok terbakar harian dan daftar Turbo bersama —
   semuanya mati total di skenario yang sama, dan tidak ada jalur
   OAuth/akun sama sekali di sana.

## Kronologi hibernasi

Hibernasinya bertahap dan disengaja, bukan hapus mendadak. Sensornya
dipasang sebelum tidurnya diputuskan:

| Fase | Perubahan | Status |
|---|---|---|
| 0 | Circuit breaker: free-limit yang bertahan melewati 3 perubahan egress terverifikasi menghentikan fetch dan menyerahkan 429 jujur (env `VAPECODE_OPENHOP_CIRCUIT_BREAKER`, `0` = matikan) | Terpasang |
| 1 | Lapisan provider disamakan mekanismenya dengan OpenCode: katalog ter-bundle + snapshot tersinkron (`catalog/snapshot.json`, `scripts/release/sync-catalog.mjs`) | Terpasang |
| 2 | Registry diperluas: OpenCode Go, Kilo, ZenMux, OrcaRouter, TokenRouter terdaftar deklaratif; provider katalog lain ter-resolve generik | Terpasang |
| 3 | Dispatch protokol map-driven; translator mengenali gate Zen v2 (`403 FreeTierError`, `426`) dengan hint yang jujur | Terpasang |
| 4 | Fingerprint header: traceparent/b3 + discovery versi minimum UA dari wording 426 gateway | Terpasang |
| 5 | Promosi OAuth: kredensial `/connect` membuat model free memakai token akun (kuota menempel akun); picker/onboarding jujur dua jalur + BYOK | Terpasang |
| 6 | Hibernasi penuh: Turbo default off → installer berhenti memasang WARP/Tor secara default → pool/predictive/broker default-off → `openHopFetch` menyusut jadi passthrough | **Disiapkan, menunggu trigger** |

Fase 6 tidak dieksekusi berdasarkan tebakan. Trigger-nya eksplisit:
circuit breaker fase 0 terbukti trip berulang di sesi nyata, atau
`403 FreeTierError` persisten. Sampai saat itu, rotasi tetap jalur utama
free seperti sebelumnya. Kill-switch yang sudah ada sejak lama tetap
berfungsi sebagai pemutus darurat kapan pun:
`VAPECODE_OPENHOP_DISABLE=1` membuat `openHopFetch` langsung
`fetch` polos (`egress.ts:433,3184`).

## Yang menggantikannya

Vapecode tidak kehilangan rumahnya. Yang dulu hanya bergantung pada
rotasi anonim sekarang berdiri di atas provider layer ala OpenCode:

- **OAuth `/connect`** — device flow + refresh penuh; free via akun,
  paid/$0 via plan terverifikasi. Jalur ini sama sekali tidak lewat
  rotasi, dan tidak bergantung pada gate anonim.
- **BYOK multi-provider** — 8 provider kompatibel OpenAI/Anthropic/
  Google/DeepSeek/OpenRouter + klasik OpenAI-compatible dari config;
  kredensial dibaca resolver yang ada (env → config → DB OpenCode).
- **Katalog yang selalu sinkron** — snapshot ter-bundle sebagai seed
  offline + refresh runtime 5 menit ber-ETag, persis pola OpenCode:
  bundled di binary, segar dari feed.
- **Kesetiaan mekanisme, bukan identitas harness** — kontrak provider
  deklaratif, semantik `bundled()`/`selectModelApi`, classifier error,
  dan header sesi/UA/trace disamakan; prompt dan tool tetap milik
  Vapecode.

## Cara membangkitkannya lagi

Hibernasi bukan kematian permanen. Bila upstream melonggarkan gate
kembali (misalnya kuota anonim per-IP dipulihkan untuk klien resmi):

1. Naikkan kembali kepercayaan pada jalur anonim: set
   `VAPECODE_OPENCODE_FREE_AUTH=public` bila perlu (promosi OAuth di
   fase 5 hanya default; env tetap override menentukan).
2. Turbo Mode sudah tersedia sebagai config (`openhopTurboMode` /
   `VAPECODE_OPENHOP_TURBO=1`); circuit breaker fase 0 tetap menjadi
   rem pengamannya.
3. Apa pun yang sudah dihibernasikan di fase 6 bisa dihidupkan ulang
   dengan mengembalikan default env-nya — kode rotasi tidak dihapus,
   hanya ditidurkan.

Yang perlu diingat bila hari itu tiba: premis yang harus diverifikasi
ulang bukanlah kodenya, melainkan kebijakan upstream-nya. Rotasi bekerja
hanya selama kuota mengikuti alamat. Sensor fase 0 adalah cara Vapecode
mengetahui kapan premis itu hidup atau mati lagi.

## Epitaf

Ia mengantar Vapecode melewati masa kuota gratis tak berbatas, lalu
menyerahkan tongkat itu ke arsitektur provider yang utuh — agar bila
suatu hari rotasi benar-benar berhenti berputar, Vapecode tetap menjadi
coding agent yang berdiri sendiri: gratis via akunmu, atau BYOK
sepenuhnya. Terima kasih atas beribu-ribu hop-nya.

*— ditulis saat `## Unreleased` masih memuat circuit breaker, katalog
bundel, dan promosi OAuth; OpenHop tertidur di `main`, bukan dihapus.*
