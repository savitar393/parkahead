<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/parkahead-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/parkahead-wordmark-light.svg">
    <img alt="ParkAhead: Prediksi Ketersediaan Parkir HDB Singapura dan Lakehouse" src="docs/assets/parkahead-wordmark-light.svg" width="540">
  </picture>

  <p>
    <strong>Know before you go.</strong> Ketersediaan live dan prediksi parkir AI 1 hingga 3 jam ke depan di lebih dari 2.000 lokasi parkir HDB Singapura.
  </p>

  <p>
    <a href="README.md">English</a> · <strong>Bahasa Indonesia</strong>
  </p>

  <p>
    <a href="https://rafah-dev.org"><img src="https://img.shields.io/badge/Aplikasi%20Live-rafah--dev.org-BEF264?labelColor=0B1120" alt="Aplikasi Live di rafah-dev.org"></a>
    <a href="https://github.com/savitar393/parkahead/actions/workflows/ci.yml"><img src="https://github.com/savitar393/parkahead/actions/workflows/ci.yml/badge.svg" alt="Status CI/CD"></a>
    <img src="https://img.shields.io/badge/Python-3.11%20%7C%203.12-3776AB?logo=python&logoColor=white" alt="Python 3.11 dan 3.12">
    <img src="https://img.shields.io/badge/React-18%20%C2%B7%20TypeScript%20%C2%B7%20Vite-61DAFB?logo=react&logoColor=0B1120" alt="React 18 TypeScript Vite">
    <img src="https://img.shields.io/badge/LightGBM-v2%20%C2%B7%2027%20fitur-4ADE80?labelColor=0B1120" alt="LightGBM v2">
    <img src="https://img.shields.io/badge/Azure-Serverless%20Lakehouse-0078D4?logo=microsoftazure&logoColor=white" alt="Microsoft Azure">
    <a href="LICENSE"><img src="https://img.shields.io/badge/Lisensi-MIT-blue.svg" alt="Lisensi MIT"></a>
  </p>

  <p>
    <a href="https://rafah-dev.org">Buka Aplikasi Live</a> ·
    <a href="#mengapa-parkahead">Mengapa ParkAhead</a> ·
    <a href="#arsitektur-sistem">Arsitektur</a> ·
    <a href="#benchmark-model">Benchmark</a> ·
    <a href="#referensi-rest-api">REST API</a> ·
    <a href="#mulai-cepat">Mulai Cepat</a>
  </p>
</div>

---

## Mengapa ParkAhead

Berputar-putar mencari tempat parkir di kawasan hunian padat Singapura menghabiskan bahan bakar, memperlambat lalu lintas lokal, dan kerap membuat kendaraan niaga tertahan di depan palang gedung parkir bertingkat setinggi 2,15 meter. Papan penghitung lot hanya menunjukkan kondisi saat ini, padahal petak kosong sering sudah terisi saat pengemudi tiba.

**ParkAhead** menjembatani celah tersebut. Setiap lima menit, pipeline serverless di Microsoft Azure mengambil data resmi *Housing and Development Board* (HDB), lalu menggabungkannya dengan metadata fasilitas, hari libur *Ministry of Manpower* (MOM), serta curah hujan *live* *National Environment Agency* (NEA). LightGBM kemudian memprediksi okupansi `+1h`, `+2h`, dan `+3h`. Pada pekan uji Singapura (`1.540` lokasi parkir aktif), model produksi mencapai **MAE 2,59 poin persentase (5,23 petak)** pada `+1h` dengan cakupan empiris **79,5% hingga 79,8%** pada pita kepercayaan 80% (`P10` hingga `P90`).

Jelajahi peta langsung di [rafah-dev.org](https://rafah-dev.org). Daftar gratis untuk sesi 12 jam agar dapat melihat prediksi multi-horizon, estimasi tarif, dan ekspor data seluruh Singapura.

---

## Apa yang dapat dilakukan

ParkAhead menyatukan aplikasi web pengemudi dan analitik tata kota di atas aliran data langsung yang sama.

| Pengguna | Manfaat utama ParkAhead |
| :--- | :--- |
| **Pengemudi dan pengunjung** | Cari kode pos enam digit blok HDB (coba `460218` untuk Blok 218 Bedok) atau 178 landmark MRT, mal, dan rumah sakit. Bandingkan petak terkini dengan prediksi `+1h`, `+2h`, dan `+3h`, status kepercayaan (`Safe Bet`, `Filling Risk`, `Likely Full`), saran `Smart Backup`, estimasi tarif resmi HDB, dan ETA berkendara. |
| **Armada multi-kendaraan** | Beralih antar petak Mobil (`C`), Motor (`Y`), dan Kendaraan Berat (`H`), saring tinggi palang minimum (`1,90 m` atau `2,15 m`) dan parkir beratap, serta lewati sensor macet secara otomatis. |
| **Penyelenggara acara** | Buat satu tautan atau undangan WhatsApp (`Plan event parking`) berisi kode pos HDB, waktu kedatangan, dan jumlah mobil. Tamu langsung memperoleh rute angkutan umum, rekomendasi prediksi mulai 3 jam sebelum acara, dan data terkini 15 menit menjelang kedatangan. |
| **Perencana kota dan tim MLOps** | Gabungkan pita kecepatan dan insiden lalu lintas [LTA DataMall](https://datamall.lta.gov.sg/) dengan tekanan parkir. Jalankan analisis penempatan EV charger (Singapore Green Plan 2030), audit kapasitas lahan, pasangan relaksasi tarif, antrean perawatan sensor IoT, serta pemantauan drift PSI 24 jam pada panel `Insights`. |

*Catatan keberlanjutan:* Dengan mengurangi jarak berkendara mencari parkir pada perjalanan terencana, ParkAhead diarahkan mendukung [Target 11.6 SDG 11 PBB](https://sdgs.un.org/goals/goal11). Pengukuran pengurangan jarak dan waktu pencarian secara nyata tetap memerlukan uji lapangan bersama pengemudi.

---

## Arsitektur sistem

ParkAhead berjalan penuh di Microsoft Azure (`rg-hdb-parking`, East Asia). Sistem ini menggabungkan akuisisi serverless, Medallion Lakehouse pada Azure Data Lake Storage Gen2, pelatihan Azure Machine Learning *scale-to-zero*, dan aplikasi Progressive Web App (PWA) React 18 pada Azure Static Web Apps.

<div align="center">
  <img src="docs/assets/parkahead-cloud-architecture.png" alt="Arsitektur Cloud dan MLOps ParkAhead di Microsoft Azure" width="100%">
  <p><em>Sumber diagram yang dapat diedit: <a href="docs/assets/parkahead-cloud-architecture.drawio">docs/assets/parkahead-cloud-architecture.drawio</a></em></p>
</div>

| Lapisan | Layanan Azure | Cara kerja |
| :--- | :--- | :--- |
| **Akuisisi dan penyimpanan** | Azure Functions (`func-hdb-parking`), Event Grid, Storage Queue, ADLS Gen2 (`sthdbparking`) | Mem-polling [data.gov.sg](https://data.gov.sg/) setiap 5 menit ke JSON Bronze yang tidak ditimpa. Worker berbasis event membersihkan baris ke Silver, mengisolasi baris cacat di Quarantine, memelihara cache fitur 169 jam (`C`, `Y`, `H`), mengompaksi Snappy Parquet harian (`gold/live_incremental/`), dan mengarsipkan lalu lintas LTA per jam (`bronze/traffic_live/`). |
| **Analitik dan pelatihan** | Azure Synapse Serverless SQL, Azure Data Factory (`adf-hdb-parking`), Azure ML (`aml-hdb-parking`) | Synapse menyusun profil diurnal 7×24 dan peringkat kepadatan pada Gold Parquet melalui CETAS. Azure Data Factory memeriksa drift setiap hari pukul `02:30 SGT` dan hanya mengirim job pelatihan ulang Azure ML *scale-to-zero* ketika gerbang drift 3 tingkat terpicu. |
| **Inferensi dan API** | Azure Functions Python v2, LightGBM v2 | Menjalankan prediksi titik dan kuantil `P10`/`P90` (`+1h`, `+2h`, `+3h`) pada setiap pergantian jam SGT, menghitung faktor penjelas TreeSHAP (`pred_contrib=True`), memuat ulang bundel model aktif melalui ETag tanpa deploy ulang, dan melayani API dengan cache `ETag` lemah. |
| **Web app dan bot** | Azure Static Web Apps (`swa-hdb-parking`), [OneMap SLA](https://www.onemap.gov.sg/), [OSRM](https://project-osrm.org/) | Menayangkan PWA React 18 + TypeScript + Vite + Leaflet di [rafah-dev.org](https://rafah-dev.org) dengan peta gelap, layer Markers/Heatmap/Traffic, time-scrubber animasi `Now -> +3h`, serta webhook bot Telegram (`POST /api/telegram/webhook`). |

---

## Kontrol akses dan keamanan

ParkAhead menerapkan prinsip *least privilege* pada lapisan infrastruktur cloud maupun lapisan aplikasi.

- **Infrastruktur cloud (Azure RBAC dan Managed Identity):** Seluruh layanan komputasi (Azure Functions, Synapse, Data Factory, dan Azure ML) terhubung ke ADLS Gen2 melalui Managed Identity dengan peran Azure RBAC per kontainer dan `allowSharedKeyAccess: false`. Infrastruktur ditulis dalam [Azure Bicep](azure/infra/main.bicep), diawasi alert Azure Monitor, serta di-deploy melalui GitHub Actions memakai OIDC tanpa kata sandi.
- **Peran aplikasi (Guest, User, dan Admin):** Pengunjung publik (`Guest`) langsung dapat melihat peta ketersediaan parkir secara *real-time*. Pendaftaran akun gratis (`User`) menyimpan hash sandi `PBKDF2-HMAC-SHA256` di ADLS Gen2 dan menerbitkan token Bearer `HMAC-SHA256` berlaku 12 jam untuk membuka prediksi, filter, detail fasilitas, Compare, Saved Places, dan ekspor bulk JSON/CSV. Akun berperan `Admin` membuka panel MLOps `Insights`, direktori pengguna, dan pemicu operasional.

---

## Benchmark model

Seluruh metrik produksi berasal dari run Azure ML yang dipromosikan `hdb-compare-20261128T003904` (versi `43fc6c67-f0be-4d8a-9f66-521c7f556448`). Partisi kronologis mencakup `892.967` baris latih, `225.741` validasi, dan `208.878` uji pada `1.540` lokasi aktif, dengan `23` sensor `constant_full` dan `21` `constant_empty` dikecualikan khusus pada data latih.

### Gerbang validasi berpasangan (+1h, seluruh Singapura)

| Kandidat / baseline | Val MAE (pp) | Val RMSE (pp) | Test MAE (pp) | Test MAE petak |
| :--- | :---: | :---: | :---: | :---: |
| **LightGBM v2 (27 fitur, aktif)** | **2,5743** | **5,5622** | **2,5896** | **5,23 petak** |
| HistGradientBoostingRegressor (27 fitur) | 2,7075 | 5,7924 | 2,7189 | 5,61 petak |
| Incumbent LightGBM v1 (14 fitur, kohort 200) | 2,8690 | 6,0825 | N/A | N/A |
| Baseline persistence (`y_hat = occ_t`) | 3,5250 | 6,9128 | 3,4880 | 8,70 petak |
| Weekly persistence (`occ_{t-167h}`) | 4,1464 | 8,1045 | 4,2752 | 11,12 petak |

LightGBM v2 menurunkan MAE validasi seluruh Singapura sebesar **10,27%** dibandingkan v1 sekaligus melampaui v1 pada irisan benchmark lama 200 lokasi (`3,4686 pp` dibanding `3,4955 pp`).

### Akurasi multi-horizon dan kalibrasi P10 hingga P90 (pekan uji)

| Horizon | LightGBM MAE | Persistence MAE | $R^2$ | MAE petak | Cakupan empiris `P10`-`P90` (target 80%) | Lebar pita rata-rata |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`+1h`** | **2,59 pp** | 3,49 pp | 0,9432 | 5,23 petak | **79,53%** | 9,17 pp |
| **`+2h`** | **3,45 pp** | 5,57 pp | 0,9185 | 7,51 petak | **79,79%** | 12,24 pp |
| **`+3h`** | **4,01 pp** | 7,46 pp | 0,9011 | 9,06 petak | **79,73%** | 15,07 pp |

### Model multi-kendaraan dan ablasi spasial v3

Seluruh jenis kendaraan dilatih dan dievaluasi pada arsip 7 pekan Singapura yang sama (`2026-09-21` hingga `2026-11-08`, partisi kronologis 4 pekan latih / 1 pekan validasi / 1 pekan uji).

| Jenis kendaraan / eksperimen | Kohort EPS dinamis | Fitur | Test `+1h` MAE | Test `+2h` / `+3h` | MAE petak | Test $R^2$ | Gain vs persistence | Cakupan `P10`-`P90` | Gain hujan NEA |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Mobil (`C`) LightGBM v2 (aktif)** | `1.540` | `27` | **2,59 pp** | 3,45 / 4,01 pp | 5,23 petak | 0,9432 | **+25,8%** | 79,5% | 0,01% |
| Mobil (`C`) ablasi spasial v3 *(diarsipkan)* | `1.540` | `31` | 2,59 pp (`2,5908`) | N/A | 5,23 petak | 0,9431 | +25,7% | N/A | N/A |
| **Motor (`Y`) LightGBM (`0519ffc5`)** | `10 / 208` (`4,8%`) | `27` | **1,97 pp** | 1,75 / 1,94 pp | 0,84 petak | 0,9668 | -25,6% | 96,0% | **3,43%** |
| **Kendaraan Berat (`H`) LightGBM (`0519ffc5`)** | `4 / 210` (`1,9%`) | `29` | **8,15 pp** | 8,21 / 8,51 pp | 6,54 petak | 0,1186 | **+39,2%** | 86,3% | 0,31% |

Tiga temuan empiris utama yang menentukan perilaku layanan:

1. **Gerbang promosi jujur untuk spasial v3:** Penambahan curah hujan stasiun terdekat dan spillover lokasi tetangga (`31` fitur, run `hdb-compare-20261201T081615`, Val MAE `2,5755 pp` vs v2 `2,5743 pp`) tidak mengungguli model v2 `27` fitur yang lebih sederhana, sehingga v2 tetap aktif dan v3 diarsipkan.
2. **Audit telemetri multi-kendaraan:** Sebanyak `95,2%` lokasi Motor (`Y`) (`140` alokasi musiman tetap, `23` selalu penuh, `33` selalu kosong) dan `98,1%` lokasi Kendaraan Berat (`H`) (`193` selalu penuh, `9` selalu kosong, `3` alokasi musiman) tidak memiliki sensor palang live per jam. Di aplikasi, lokasi statis ditandai `Season lot` alih-alih menampilkan angka prediksi buatan.
3. **Karakteristik spesifik kendaraan:** Lokasi Kendaraan Berat (`H`) dinamis (`Q8`, `Q88`, `BM6`, `U11`) memangkas MAE test sebesar **+39,2%** dibanding persistence dengan `29` fitur. Model Motor (`Y`) memberi porsi kontribusi curah hujan NEA sebesar **3,43%** (dibanding `0,01%` pada mobil), meski persistence tetap sulit dikalahkan pada pekan uji (`1,57 pp`) karena 9 dari 10 sensor motor dinamis hanya berubah beberapa kali dalam seminggu.

---

## Referensi REST API

Base URL: `https://func-hdb-parking-hyh8ghazbjgzfnab.eastasia-01.azurewebsites.net/api`

Endpoint baca mengembalikan header `ETag` lemah dan mendukung permintaan kondisional (`If-None-Match` -> `304 Not Modified`) dengan cache respons terbatas di memori. Rute terautentikasi menerima header `Authorization: Bearer <token>` atau `X-API-Key: <token>`.

| Metode | Endpoint | Akses | Kegunaan |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Publik | Kesegaran data live, status prediksi, ringkasan cuaca, dan metadata model aktif |
| `POST` | `/auth/register`, `/auth/login` | Publik | Pendaftaran akun baru atau login untuk memperoleh token sesi 12 jam |
| `GET` | `/auth/status` | User (Token 12 jam) | Memeriksa validitas token aktif, peran, dan sisa waktu sesi |
| `GET` | `/carparks` | Publik / User | Tanpa token mengembalikan data aktual untuk peta publik. Dengan token menambahkan prediksi `+1h/+2h/+3h`, pita `P10`-`P90`, dan filter lengkap (`q`, `lot_type=C\|Y\|H`, `sheltered_only`, `min_gantry_height`, `free_parking_only`, `night_parking_only`, `bbox`) |
| `GET` | `/carparks/{id}` | User (Token 12 jam) | Detail satu lokasi meliputi faktor penjelas TreeSHAP, `lots_by_type` (`Y`/`H`), dan `data_quality_detail` |
| `GET` | `/carparks/{id}/history` | User (Token 12 jam) | Deret waktu per jam hingga 168 jam (`hours=12\|24\|48`, `lot_type=C\|Y\|H`), overlay prediksi vs aktual, dan celah jam hilang |
| `GET` | `/carparks/{id}/forecast` | User (Token 12 jam) | Prediksi multi-horizon, pita `P10`-`P90`, faktor TreeSHAP, dan konteks cuaca |
| `GET` | `/alternatives` | User (Token 12 jam) | Lokasi alternatif terdekat dalam `radius_m` (sensor macet dikecualikan secara default) |
| `GET` | `/summary` | User (Token 12 jam) | KPI seluruh Singapura, curah hujan NEA live, kualitas sensor, tren 24 jam, dan analitik Gold Synapse |
| `GET` | `/model-health` | User (Token 12 jam) | Benchmark model Mobil (`C`) dan tambahan (`Y`/`H`), feature importance, dan laporan drift PSI 24 jam |
| `GET` | `/traffic` | User (Token 12 jam) | Ringkasan kemacetan live LTA `v4/TrafficSpeedBands`, poliline ruas padat, `TrafficIncidents`, dan kepadatan taksi |
| `GET` | `/urban-analytics` | User (Token 12 jam) | Hotspot pencarian parkir, lokasi EV charger, audit kapasitas lahan, relaksasi tarif, KPI armada, dan antrean perawatan sensor IoT |
| `GET` | `/bulk/export` | User (Token 12 jam) | Ekspor data parkir dan prediksi seluruh Singapura (`?format=json` atau `?format=csv`) |
| `GET` | `/console/users` | Admin (RBAC) | Daftar akun terdaftar tanpa *password hash* |
| `POST` | `/console/ops/infer-batch`, `/console/ops/evaluate-drift` | Admin (RBAC) | Pemicu inferensi batch atau evaluasi drift dari panel admin |
| `POST` | `/ops/infer-batch`, `/ops/evaluate-drift` | Function Key | Pemicu terorkestrasi oleh layanan Azure untuk inferensi per jam dan evaluasi drift harian |
| `POST` | `/telegram/webhook` | Webhook Secret | Webhook bot Telegram untuk perintah `/start` dan `/park <landmark/area> [sheltered] [1h\|2h\|3h] [cheap]` |

---

## Mulai cepat

### Prasyarat

- Python `3.11` atau `3.12` untuk pengujian backend dan linting.
- Node.js `20+` dan npm untuk aplikasi web ParkAhead.
- Azure CLI dengan Bicep (`az bicep install`) untuk validasi atau deploy infrastruktur.
- Docker Desktop (opsional, hanya untuk menjalankan pipeline lokal PySpark).

### 1. Jalankan pengujian backend dan ML

Pasang paket beserta dependensi `dev` dan `ml` untuk memverifikasi logika akuisisi, paritas byte `enrichment.py`, drift PSI 24 jam, sesi RBAC, dan TreeSHAP sebelum melakukan perubahan.

```bash
pip install -e ".[dev,ml]"
pytest -q
ruff check src azure/functions azure/ml
```

Seluruh `95` unit test Python di `tests/` (termasuk `23` di `test_azure_functions.py` dan `5` di `test_bulk_auth.py`) harus lulus, dan Ruff keluar dengan kode `0`.

### 2. Jalankan frontend ParkAhead secara lokal

Pasang dependensi dengan `npm ci` untuk memverifikasi perencana kunjungan, perhitungan tarif resmi HDB, dan indeks landmark sebelum menjalankan server pengembangan Vite.

```bash
cd web
npm ci
npm test
npm run dev
```

Untuk memeriksa kompilasi TypeScript dan membuat bundel PWA produksi pada `web/dist`:

```bash
cd web
npm run build
```

### 3. Validasi templat Azure Bicep

Kompilasi dan periksa berkas Bicep sebelum menjalankan `what-if` pada `rg-hdb-parking` agar perubahan infrastruktur tetap aman dan dapat direproduksi.

```bash
az bicep build --file azure/infra/main.bicep --outfile /tmp/main.json
az bicep lint --file azure/infra/main.bicep
az deployment group what-if -g rg-hdb-parking --template-file azure/infra/main.bicep --parameters azure/infra/main.bicepparam
```

### 4. Perbarui indeks kode pos HDB (opsional)

Pencarian kode pos pada `web/src/data/hdb-blocks.json` dibangun dari [dataset HDB Existing Building](https://data.gov.sg/datasets/d_16b157c52ed637edd6ba1232e026258d/view) (diakses 1 Desember 2026 di bawah [Singapore Open Data Licence](https://data.gov.sg/open-data-licence)). Untuk membangun ulang dari berkas GeoJSON terbaru:

```bash
python scripts/build_hdb_block_index.py <lokasi-geojson>
```

---

## Deploy Azure dan MLOps

Jalankan skrip PowerShell berikut dari direktori akar repositori di Windows untuk memperbarui layanan produksi atau memulai pelatihan ulang Azure ML.

| Komponen | Perintah PowerShell |
| :--- | :--- |
| **Deploy Azure Functions** | `.\azure\scripts\deploy_functions.ps1` |
| **Latih Mobil (`C`) LightGBM v2 di Azure ML** | `.\azure\scripts\run_aml_train_compare.ps1 -CodeVersion 5` |
| **Latih Motor (`Y`) & Berat (`H`) di Azure ML** | `.\azure\scripts\run_aml_train_aux.ps1 -CodeVersion 2` |
| **Sinkron curah hujan historis NEA** | `python .\azure\scripts\sync_nea_rainfall.py` |
| **Deploy ParkAhead PWA ke SWA** | `npx --yes @azure/static-web-apps-cli deploy .\web\dist --deployment-token $env:SWA_TOKEN --env production` |

Job deploy opt-in pada [.github/workflows/ci.yml](.github/workflows/ci.yml) menggunakan `AZURE_STATIC_WEB_APPS_API_TOKEN` untuk Static Web Apps dan OIDC tanpa kata sandi (`AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`) yang dibatasi khusus untuk branch `main` dan `rg-hdb-parking`.

---

## Struktur repositori

```text
parkahead/
├── .github/workflows/ci.yml   # Tes Python, Ruff, build PWA Vite, lint Bicep, deploy OIDC opt-in
├── azure/
│   ├── adf/                   # Pipeline ETL lakehouse, gerbang drift MLOps, dan trigger harian
│   ├── functions/             # Azure Functions Python v2: ingest, inferensi, auth RBAC, dan HTTP API
│   ├── infra/                 # Azure Bicep IaC (main.bicep, main.bicepparam, modul monitoring)
│   ├── ml/                    # Trainer Azure ML v2, modul enrichment identik, kompaksi Silver harian
│   ├── scripts/               # Skrip PowerShell & Python untuk deploy, training, dan sinkron NEA
│   └── synapse/sql/           # Kueri analitik CETAS Synapse Serverless SQL
├── docs/assets/               # Wordmark SVG ParkAhead (gelap/terang) dan diagram arsitektur
├── scripts/                   # Utilitas pipeline lokal dan pembuat indeks kode pos HDB
├── sql/                       # View smoke test Synapse dan skrip kredensial Managed Identity
├── src/hdb_parking/           # Paket ingest lokal, validasi, PySpark ETL, dan ML
├── tests/                     # 95 unit test Python (pipeline lokal + Azure Functions, ML, dan auth RBAC)
└── web/                       # Aplikasi PWA ParkAhead React 18 + TypeScript + Vite + Leaflet (12 unit test)
```

---

## Keterbatasan dan sumber data

- **Estimasi statistik, bukan reservasi:** Prediksi okupansi (`+1h`, `+2h`, `+3h`) dan pita `P10` hingga `P90` didasarkan pada pola historis, hari libur, serta curah hujan, sehingga tidak mengantisipasi penutupan palang mendadak atau acara lokal tidak terjadwal.
- **Estimasi tarif berbasis aturan:** Perkiraan biaya mengikuti [tarif parkir jangka pendek resmi HDB](https://www.hdb.gov.sg/car-parks/shortterm-parking/short-term-parking-charges) (Mobil `S$0,60/30m` standar, `S$1,20/30m` puncak Central Area, batas malam `S$5,00`; Motor `S$0,65/sesi`; Berat `S$1,20/30m`), aturan katalog HDB, dan hari libur MOM. Deteksi Central Area memakai aproksimasi bounding box koordinat sehingga lokasi di perbatasan zona dapat berbeda dari tarif gerbang aktual.
- **ETA rute jalan:** Durasi dan jarak berkendara memanfaatkan layanan [OSRM](https://project-osrm.org/) publik (belum menyesuaikan kemacetan live) dengan estimasi kecepatan perkotaan sebagai cadangan.
- **Kualitas sensor dan penghitung statis:** Lokasi Mobil (`C`) yang terus berada di 0% atau 100% selama minimal 48 jam dalam jendela 72 jam ditandai (`constant_full` atau `constant_empty`), dikecualikan dari pelatihan dan alternatif, serta disembunyikan secara default di Explore. Penghitung musiman statis pada `Y` dan `H` diberi label `Season lot`.
- **Aktivasi bot Telegram:** `POST /api/telegram/webhook` sudah aktif dan mulai mengirim balasan ke Telegram setelah `TELEGRAM_BOT_TOKEN` dan `TELEGRAM_WEBHOOK_SECRET` diatur pada App Settings Azure Functions.

Penyedia data dan peta resmi:

- Ketersediaan parkir, informasi fasilitas, dan jejak gedung HDB melalui [data.gov.sg](https://data.gov.sg/).
- Pita kecepatan jalan dan insiden lalu lintas melalui [LTA DataMall](https://datamall.lta.gov.sg/).
- Ketersediaan taksi Singapura dan curah hujan 5-menitan NEA melalui [api.data.gov.sg](https://api.data.gov.sg/).
- Hari libur nasional melalui [Ministry of Manpower (MOM)](https://www.mom.gov.sg/employment-practices/public-holidays).
- Peta dasar oleh [OneMap SLA Singapore](https://www.onemap.gov.sg/) dan routing jalan oleh [OSRM](https://project-osrm.org/).

## Lisensi

Dirilis di bawah [Lisensi MIT](LICENSE). Partisipasi komunitas mengikuti [Kode Etik](CODE_OF_CONDUCT.md).
