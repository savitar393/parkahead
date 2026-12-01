<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/parkahead-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/parkahead-wordmark-light.svg">
    <img alt="ParkAhead: Prediksi Ketersediaan Parkir HDB Singapura & Lakehouse" src="docs/assets/parkahead-wordmark-light.svg" width="540">
  </picture>

  <p>
    <a href="README.md">English</a> · <strong>Bahasa Indonesia</strong>
  </p>

  <p>
    <a href="https://github.com/savitar393/parkahead/actions/workflows/ci.yml"><img src="https://github.com/savitar393/parkahead/actions/workflows/ci.yml/badge.svg" alt="Status CI/CD"></a>
    <img src="https://img.shields.io/badge/python-3.11%20%7C%203.12-3776AB?logo=python&logoColor=white" alt="Python 3.11 | 3.12">
    <img src="https://img.shields.io/badge/React-18%20%C2%B7%20TypeScript%20%C2%B7%20Vite-61DAFB?logo=react&logoColor=0B1120" alt="React 18 TypeScript Vite">
    <img src="https://img.shields.io/badge/LightGBM-v2%20%C2%B7%2027%20fitur-4ADE80?logoColor=0B1120" alt="LightGBM v2">
    <img src="https://img.shields.io/badge/Azure-Serverless%20Lakehouse-0078D4?logo=microsoftazure&logoColor=white" alt="Microsoft Azure">
  </p>

  <p>
    <a href="https://green-flower-0c6bb4600.4.azurestaticapps.net"><img src="https://img.shields.io/badge/Aplikasi%20Live-ParkAhead%20PWA-BEF264?labelColor=0B1120" alt="Aplikasi Live ParkAhead PWA"></a>
    <a href="azure/infra/main.bicep"><img src="https://img.shields.io/badge/IaC-Azure%20Bicep-0089D6" alt="Azure Bicep IaC"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/lisensi-MIT-blue.svg" alt="Lisensi MIT"></a>
    <a href="CODE_OF_CONDUCT.md"><img src="https://img.shields.io/badge/Contributor%20Covenant-2.1-4baaaa.svg" alt="Contributor Covenant 2.1"></a>
  </p>
</div>

| Dokumentasi | Tautan Cepat |
| :--- | :--- |
| **Aplikasi Web Live** | [![ParkAhead PWA](https://img.shields.io/badge/buka-ParkAhead%20PWA-BEF264?labelColor=0B1120)](https://green-flower-0c6bb4600.4.azurestaticapps.net) |
| **REST API** | [![Health Check](https://img.shields.io/badge/api-health%20%7C%20carparks%20%7C%20forecast-0284C7)](https://func-hdb-parking-hyh8ghazbjgzfnab.eastasia-01.azurewebsites.net/api/health) |
| **Panduan** | [Arsitektur](#arsitektur) · [Benchmark Model](#benchmark-model) · [Referensi API](#referensi-rest-api) · [Mulai Cepat](#mulai-cepat) · [Deploy Azure](#deploy-azure-dan-mlops) |

---

## Ringkasan

**ParkAhead** membantu pengemudi yang melakukan kunjungan terjadwal ke blok HDB memilih tempat parkir sebelum berangkat. Di halaman Home, masukkan kode pos enam digit (coba **460218**, Blok 218 di Bedok), pilih kondisi terkini atau waktu kedatangan, lalu tekan **Find parking**. Aplikasi menampilkan pilihan utama dan, jika tersedia, satu cadangan dalam radius 800 m dari blok. Setiap pilihan dilengkapi petunjuk berkendara dan rute jalan kaki ke gedung. Angka jarak pada kartu dihitung secara garis lurus.

Untuk acara komunitas, pilih **Plan parking for an event** di Home. Masukkan kode pos, waktu kedatangan di Singapura, dan jumlah mobil. Undangan bisa disalin atau dibagikan lewat WhatsApp. Tamu langsung bisa membuka rute angkutan umum. Mulai tiga jam sebelum acara, aplikasi mencari prediksi terdekat dalam selisih 30 menit dari jadwal kedatangan dan menampilkan parkir yang diperkirakan cukup untuk rombongan. Dalam 15 menit menjelang acara, aplikasi beralih ke data terkini. Ketersediaan tempat tetap bergantung pada kondisi saat tiba.

Kontribusi yang dituju untuk **SDG 11, target 11.6**, adalah mengurangi jarak berkendara saat mencari parkir dalam perjalanan yang sudah direncanakan. Uji lapangan dengan pengemudi yang melakukan kunjungan rumah dapat mengukur keberhasilan parkir di pilihan pertama, jarak berkendara tambahan, dan waktu sejak memasuki kawasan hingga tiba di blok. Dampak tersebut masih perlu diuji. [Target 11.6 PBB](https://sdgs.un.org/goals/goal11)

Indeks kode pos menggunakan data HDB Existing Building yang diakses pada 1 Desember 2026 dan tersedia berdasarkan Singapore Open Data Licence. Untuk memperbaruinya, unduh GeoJSON lalu jalankan `python scripts/build_hdb_block_index.py <lokasi-geojson>`. [Data gedung HDB](https://data.gov.sg/datasets/d_16b157c52ed637edd6ba1232e026258d/view) · [Lisensi data terbuka Singapura](https://data.gov.sg/open-data-licence)

Sistem ini mengambil data resmi ketersediaan parkir HDB setiap 5 menit, memperkaya fitur temporal dengan metadata fasilitas HDB, hari libur nasional MOM Singapura, dan curah hujan live NEA, menyajikan rentang kepercayaan `P10` hingga `P90` beserta penjelasan faktor TreeSHAP melalui Azure Functions, serta memantau akurasi live dan drift PSI seimbang diurnal secara otomatis.

### Kapabilitas Utama

- **Lakehouse Medallion Berbasis Event di ADLS Gen2:** Mengambil snapshot `api.data.gov.sg` setiap 5 menit ke kontainer Bronze JSON, memicu normalisasi Silver lewat Event Grid dan Storage Queue, memelihara cache fitur bergulir 169 jam, serta mengompaksi event Silver harian ke Snappy Parquet (`gold/live_incremental/`) tanpa membangunkan Synapse Spark.
- **LightGBM v2 Full-Island Multi-Horizon:** Sembilan booster LightGBM (total `9,21 MB`) dilatih pada kohort dinamis `1.540` carpark di seluruh Singapura (mengecualikan sensor macet secara ketat pada split training) menggunakan `27` fitur lintas domain, menghasilkan prediksi titik `+1h`, `+2h`, dan `+3h` disertai pita kepercayaan 80% (`P10` hingga `P90`) yang monotonik serta penjelasan TreeSHAP (`pred_contrib=True`).
- **MLOps Closed-Loop dan Gerbang Drift 3-Tier:** Mengevaluasi MAE/RMSE live prospektif, Input PSI bergulir 24 jam yang tahan siklus diurnal, Prediction PSI, dan usia model 7 hari dengan penjaga cooldown 48 jam. Azure Data Factory menjalankan pemeriksaan terjadwal harian (`02:30 SGT`) dan hanya mengirim job retraining Azure ML scale-to-zero jika gerbang drift terpicu.
- **Dashboard ParkAhead React / PWA:** Peta interaktif OneMap mode gelap dengan pilihan horizon `Now | +1h | +2h | +3h`, filter pengemudi (beratap/sheltered, tinggi gantry minimum, parkir gratis Minggu/Hari Libur, parkir malam, penyembunyian otomatis sensor macet), estimasi waktu tempuh jalan OSRM, grafik pita kepercayaan 80%, penjelasan TreeSHAP, dan panel kesehatan model MLOps.
- **Kesiapan Produksi:** Autentikasi Managed Identity tanpa password di seluruh layanan Azure (`allowSharedKeyAccess: false` pada ADLS Gen2), deklarasi lengkap Azure Bicep IaC, alert Azure Monitor (kegagalan request, exception, dan henti ingest 30 menit), serta CI/CD GitHub Actions berbasis OIDC Federated Credentials.

---

## Arsitektur

<div align="center">
  <img src="docs/assets/parkahead-cloud-architecture.png" alt="Arsitektur Cloud dan MLOps ParkAhead di Microsoft Azure" width="100%">
  <p><em>Sumber diagram yang dapat diedit: <a href="docs/assets/parkahead-cloud-architecture.drawio">docs/assets/parkahead-cloud-architecture.drawio</a></em></p>
</div>

---

## Benchmark Model

Angka berikut berasal langsung dari run Azure ML yang dipromosikan `hdb-compare-20261128T003904` (versi model `43fc6c67-f0be-4d8a-9f66-521c7f556448`), dievaluasi secara kronologis tanpa tumpang tindih (`892.967` baris train, `225.741` validasi, `208.878` test pada `1.540` carpark dinamis, dengan `23` sensor `constant_full` dan `21` `constant_empty` dikecualikan khusus pada data training).

### Gerbang Validasi Berpasangan (+1h, Kohort Full-Island)

| Kandidat / Baseline | Val MAE (pp) | Val RMSE (pp) | Test MAE (pp) | MAE Lot Tersedia (Test) |
| :--- | :---: | :---: | :---: | :---: |
| **LightGBM v2 (27 fitur, Dipromosikan)** | **2,5743** | **5,5622** | **2,5896** | **5,23 lot** |
| HistGradientBoostingRegressor (27 fitur) | 2,7075 | 5,7924 | 2,7189 | 5,61 lot |
| Incumbent LightGBM v1 (14 fitur, kohort 200) | 2,8690 | 6,0825 | — | — |
| Baseline Persistence (`y_hat = occ_t`) | 3,5250 | 6,9128 | 3,4880 | 8,70 lot |
| Baseline Weekly Persistence (`occ_{t-167h}`) | 4,1464 | 8,1045 | 4,2752 | 11,12 lot |

LightGBM v2 menurunkan MAE validasi full-island berpasangan sebesar **10,27%** dibanding incumbent v1, sekaligus memperbaiki akurasi pada irisan benchmark lama 200 carpark (`3,4686 pp` dibanding `3,4955 pp`).

### Akurasi Multi-Horizon dan Kalibrasi `P10`–`P90` (Pekan Test)

| Horizon | LightGBM MAE | Persistence MAE | $R^2$ | Lots MAE | Cakupan Empiris `P10`–`P90` (Target 80%) | Lebar Pita Rata-rata |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`+1h`** | **2,59 pp** | 3,49 pp | 0,9432 | 5,23 lot | **79,53%** | 9,17 pp |
| **`+2h`** | **3,45 pp** | 5,57 pp | 0,9185 | 7,51 lot | **79,79%** | 12,24 pp |
| **`+3h`** | **4,01 pp** | 7,46 pp | 0,9011 | 9,06 lot | **79,73%** | 15,07 pp |

---

## Referensi REST API

Base URL: `https://func-hdb-parking-hyh8ghazbjgzfnab.eastasia-01.azurewebsites.net/api`

Seluruh endpoint publik `GET` menyertakan header HTTP `ETag` lemah dan mendukung permintaan kondisional (`If-None-Match` -> `304 Not Modified`) dengan cache respons terbatas di memori.

| Metode | Endpoint | Autentikasi | Kegunaan |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Anonim | Usia kesegaran data live, status prediksi, ringkasan cuaca, dan model aktif |
| `GET` | `/carparks` | Anonim | Daftar carpark terfilter beserta prediksi `+1h/+2h/+3h` dan pita `P10`–`P90` (`q`, `free_parking_only`, `night_parking_only`, `sheltered_only`, `min_gantry_height`, `exclude_constant_full`, bbox) |
| `GET` | `/carparks/{id}` | Anonim | Detail satu carpark lengkap dengan `explanation` TreeSHAP dan `data_quality_detail` |
| `GET` | `/carparks/{id}/history` | Anonim | Deret waktu ketersediaan per jam hingga 168 jam (`hours=12\|24\|48`) dengan celah jam hilang yang dipertahankan |
| `GET` | `/carparks/{id}/forecast` | Anonim | Prediksi multi-horizon, pita `P10`–`P90`, faktor TreeSHAP, dan konteks cuaca |
| `GET` | `/alternatives` | Anonim | Carpark terdekat dengan ketersediaan lebih baik dalam `radius_m` (sensor macet dikecualikan secara default) |
| `GET` | `/summary` | Anonim | KPI agregat pulau, cuaca NEA live, ringkasan kualitas sensor, tren 24 jam, dan analitik Gold Synapse |
| `GET` | `/model-health` | Anonim | Metadata model aktif, metrik multi-horizon, feature importance, dan laporan drift 3-tier rolling-24h PSI |
| `POST` | `/ops/infer-batch` | Function Key | Menjalankan inferensi batch seluruh carpark dan menyegarkan `weather/latest.json` |
| `POST` | `/ops/evaluate-drift` | Function Key | Menghitung ulang MAE prospektif, rolling-24h PSI, dan keputusan retrain 3-tier |

---

## Struktur Repositori

```text
parkahead/
├── .github/workflows/ci.yml           # Uji CI, build frontend, lint Bicep, dan deploy OIDC opt-in
├── azure/
│   ├── adf/                           # Definisi pipeline ETL, gerbang drift MLOps, dan trigger jadwal harian
│   ├── functions/                     # Azure Functions Python v2: ingest, inferensi, drift, dan HTTP API
│   ├── infra/                         # Azure Bicep IaC (main.bicep, main.bicepparam, modul monitoring)
│   ├── ml/                            # Trainer Azure ML v2, modul enrichment identik, kompaksi Silver harian
│   ├── scripts/                       # Skrip PowerShell & Python untuk deploy, training, seeding, dan sinkron NEA
│   └── synapse/sql/                   # Kueri CETAS analitik Synapse Serverless SQL
├── docs/assets/                       # Logo wordmark SVG ParkAhead & diagram arsitektur cloud
├── sql/                               # View smoke test Synapse dan skrip kredensial Managed Identity
├── src/hdb_parking/                   # Paket ingest lokal, validasi, PySpark ETL, dan ML
├── tests/                             # Uji pipeline lokal + 14 unit test Azure Functions/ML v2
└── web/                               # Aplikasi PWA ParkAhead (React 18 + TypeScript + Vite + Leaflet + Recharts)
```

---

## Mulai Cepat

### Prasyarat

- Python `3.11` atau `3.12` (untuk pengujian backend dan linting)
- Node.js `20+` dan npm (untuk frontend ParkAhead)
- Azure CLI dengan Bicep (`az bicep install`) untuk validasi atau deploy infrastruktur
- Docker Desktop (opsional, hanya jika menjalankan pipeline lokal PySpark)

### 1. Jalankan Unit Test Backend & ML secara Lokal

```bash
pip install -e ".[dev,ml]"
pytest -q
ruff check src azure/functions azure/ml
```

Hasil yang diharapkan: seluruh tes di `tests/` lulus (termasuk paritas `enrichment.py`, rolling-24h PSI, deteksi sensor macet, monotonisitas kuantil multi-horizon, dan TreeSHAP) serta Ruff selesai dengan kode keluar `0`.

### 2. Jalankan Frontend ParkAhead secara Lokal

```bash
cd web
npm ci
npm run dev
```

Untuk membuat dan memverifikasi bundel PWA produksi:

```bash
cd web
npm run build
```

### 3. Validasi Infrastruktur Bicep

```bash
az bicep build --file azure/infra/main.bicep --outfile /tmp/main.json
az bicep lint --file azure/infra/main.bicep
az deployment group what-if -g rg-hdb-parking --template-file azure/infra/main.bicep --parameters azure/infra/main.bicepparam
```

---

## Deploy Azure dan MLOps

| Komponen | Perintah (PowerShell di Windows) |
| :--- | :--- |
| **Deploy Azure Functions** | `.\azure\scripts\deploy_functions.ps1` |
| **Jalankan Training Azure ML v2** | `.\azure\scripts\run_aml_train_compare.ps1 -CodeVersion 4` |
| **Sinkron Curah Hujan Historis NEA** | `python .\azure\scripts\sync_nea_rainfall.py` |
| **Deploy ParkAhead ke SWA** | `npx --yes @azure/static-web-apps-cli deploy .\web\dist --deployment-token $env:SWA_TOKEN --env production` |

Job deploy manual pada [.github/workflows/ci.yml](.github/workflows/ci.yml) memakai `AZURE_STATIC_WEB_APPS_API_TOKEN` untuk SWA dan OIDC tanpa password (`AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`) yang dibatasi khusus ke branch `main` dan `rg-hdb-parking`.

---

## Keterbatasan dan Sumber Data

- **Estimasi Statistik:** Prediksi okupansi (`+1h`, `+2h`, `+3h`) dan pita `P10`–`P90` mencerminkan pola historis, hari libur, serta curah hujan, bukan jaminan slot parkir atau penutupan palang mendadak.
- **ETA Rute Jalan:** Durasi dan jarak berkendara pada ParkAhead memakai layanan routing jalan publik OSRM Singapura (belum mempertimbangkan kemacetan live) dengan estimasi fallback kecepatan perkotaan bila tidak terjangkau.
- **Kualitas Sensor:** Carpark HDB yang melaporkan okupansi statis 0% atau 100% selama minimal 48 jam dalam jendela 72 jam ditandai (`constant_full` / `constant_empty`), dikecualikan dari pelatihan model dan alternatif terdekat, serta disembunyikan secara default di Explore.
- **Sumber Data Resmi:**
  - HDB Carpark Availability & Carpark Information melalui [data.gov.sg](https://data.gov.sg/)
  - Pembacaan Curah Hujan 5-Menitan NEA melalui [api.data.gov.sg](https://api.data.gov.sg/v1/environment/rainfall)
  - Hari Libur Nasional Singapura melalui [Ministry of Manpower (MOM)](https://www.mom.gov.sg/employment-practices/public-holidays)
  - Peta oleh [OneMap SLA Singapore](https://www.onemap.gov.sg/) dan routing jalan oleh [OSRM](https://project-osrm.org/)

## Lisensi

Dirilis di bawah [Lisensi MIT](LICENSE). Partisipasi komunitas mengacu pada [Kode Etik](CODE_OF_CONDUCT.md).
