<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/parkahead-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/parkahead-wordmark-light.svg">
    <img alt="ParkAhead: Singapore HDB Parking Forecast and Lakehouse" src="docs/assets/parkahead-wordmark-light.svg" width="540">
  </picture>

  <p>
    <strong>Know before you go.</strong> Live availability and 1-to-3-hour AI parking forecasts across 2,000+ Singapore HDB car parks.
  </p>

  <p>
    <strong>English</strong> · <a href="README.id.md">Bahasa Indonesia</a>
  </p>

  <p>
    <a href="https://rafah-dev.org"><img src="https://img.shields.io/badge/Live%20App-rafah--dev.org-BEF264?labelColor=0B1120" alt="Live App at rafah-dev.org"></a>
    <a href="https://github.com/savitar393/parkahead/actions/workflows/ci.yml"><img src="https://github.com/savitar393/parkahead/actions/workflows/ci.yml/badge.svg" alt="CI/CD Status"></a>
    <img src="https://img.shields.io/badge/Python-3.11%20%7C%203.12-3776AB?logo=python&logoColor=white" alt="Python 3.11 and 3.12">
    <img src="https://img.shields.io/badge/React-18%20%C2%B7%20TypeScript%20%C2%B7%20Vite-61DAFB?logo=react&logoColor=0B1120" alt="React 18 TypeScript Vite">
    <img src="https://img.shields.io/badge/LightGBM-v2%20%C2%B7%2027%20features-4ADE80?labelColor=0B1120" alt="LightGBM v2">
    <img src="https://img.shields.io/badge/Azure-Serverless%20Lakehouse-0078D4?logo=microsoftazure&logoColor=white" alt="Microsoft Azure">
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License"></a>
  </p>

  <p>
    <a href="https://rafah-dev.org">Open Live App</a> ·
    <a href="#why-parkahead">Why ParkAhead</a> ·
    <a href="#system-architecture">Architecture</a> ·
    <a href="#model-benchmarks">Benchmarks</a> ·
    <a href="#rest-api-reference">REST API</a> ·
    <a href="#quick-start">Quick Start</a>
  </p>
</div>

---

## Why ParkAhead

Circling a packed Singapore housing estate burns fuel, slows neighborhood roads, and often leaves commercial vans stuck outside 2.15 m multi-storey gantries. Live lot counters show what's open right now, yet those spaces often vanish by the time you drive across town.

**ParkAhead** closes that gap. Every five minutes, a serverless Azure pipeline pulls official Housing and Development Board (HDB) lot counts and joins them with site metadata, Ministry of Manpower (MOM) holidays, and live National Environment Agency (NEA) rain data. LightGBM then predicts `+1h`, `+2h`, and `+3h` demand. On the unseen test week (`1,540` active car parks), the live model hits **2.59 pp (5.23 lots) MAE** at `+1h`, with **79.5% to 79.8%** coverage on its 80% (`P10` to `P90`) band.

Explore the live map at [rafah-dev.org](https://rafah-dev.org). Sign in with a free 12-hour session to view multi-horizon forecasts, fee estimates, and island-wide exports.

---

## What you can do

ParkAhead pairs a fast driver web app with city-wide analytics built on the same live data stream.

| Audience | What ParkAhead gives you |
| :--- | :--- |
| **Drivers and visitors** | Search any six-digit HDB postal code (try `460218` for Block 218 Bedok) or 178 curated MRT, mall, and hospital landmarks. Compare live counts with `+1h`, `+2h`, and `+3h` forecasts, plain-English verdicts (`Safe Bet`, `Filling Risk`, `Likely Full`), 1-tap `Smart Backup` picks, official rule-based HDB fees, and driving ETA. |
| **Multi-vehicle fleets** | Switch between Car (`C`), Motorcycle (`Y`), and Heavy Vehicle (`H`) views, filter by gantry clearance (`1.90 m` or `2.15 m`) and sheltered lots, and skip stuck sensors automatically. |
| **Event organizers** | Create one shareable link or WhatsApp invite (`Plan event parking`) with the HDB postal code, arrival time, and expected car count. Guests get public transport directions immediately, forecast picks within three hours of arrival, and live counts within 15 minutes. |
| **Urban planners and MLOps teams** | Overlay live [Land Transport Authority (LTA) DataMall](https://datamall.lta.gov.sg/) traffic speed bands and incidents on parking pressure. Run EV charger siting, land capacity audits, surge-pricing relief checks, IoT sensor maintenance exports, and rolling 24-hour PSI drift monitoring in `Insights`. |

*Impact note:* By cutting wasted cruising on planned HDB trips, ParkAhead supports [UN SDG 11, target 11.6](https://sdgs.un.org/goals/goal11). Measuring actual drops in cruising distance and search time still needs a field pilot with drivers.

---

## System architecture

ParkAhead runs end-to-end on Microsoft Azure (`rg-hdb-parking`, East Asia). It combines serverless data ingestion, an Azure Data Lake Storage Gen2 Medallion Lakehouse, scale-to-zero Azure Machine Learning training, and a React 18 Progressive Web App (PWA) on Azure Static Web Apps.

<div align="center">
  <img src="docs/assets/parkahead-cloud-architecture.png" alt="ParkAhead Cloud and MLOps Architecture on Microsoft Azure" width="100%">
  <p><em>Editable diagram source: <a href="docs/assets/parkahead-cloud-architecture.drawio">docs/assets/parkahead-cloud-architecture.drawio</a></em></p>
</div>

| Layer | Azure services | How it works |
| :--- | :--- | :--- |
| **Ingestion and storage** | Azure Functions (`func-hdb-parking`), Event Grid, Storage Queue, ADLS Gen2 (`sthdbparking`) | Polls [data.gov.sg](https://data.gov.sg/) every 5 minutes into immutable Bronze JSON. Event-driven workers clean rows into Silver, isolate bad records in Quarantine, maintain 169-hour rolling feature caches (`C`, `Y`, `H`), compact daily Snappy Parquet (`gold/live_incremental/`), and archive hourly gzipped LTA traffic snapshots (`bronze/traffic_live/`). |
| **Analytics and training** | Azure Synapse Serverless SQL, Azure Data Factory (`adf-hdb-parking`), Azure ML (`aml-hdb-parking`) | Synapse builds 7×24 diurnal profiles and pressure rankings in Gold Parquet via CETAS. Azure Data Factory runs a daily drift check at `02:30 SGT` and submits scale-to-zero Azure ML retraining jobs only when the 3-tier drift gate triggers. |
| **Inference and API** | Azure Functions Python v2, LightGBM v2 | Scores `+1h`, `+2h`, and `+3h` point and `P10`/`P90` quantile boosters on every Singapore hour change, computes vectorized TreeSHAP (`pred_contrib=True`) explanations, hot-reloads promoted bundles via blob ETag, and serves HTTP responses with weak `ETag` caching. |
| **Web app and companion** | Azure Static Web Apps (`swa-hdb-parking`), [OneMap SLA](https://www.onemap.gov.sg/), [OSRM](https://project-osrm.org/) | Hosts the React 18 + TypeScript + Vite + Leaflet PWA at [rafah-dev.org](https://rafah-dev.org) with dark map tiles, Markers/Heatmap/Traffic layers, an animated `Now -> +3h` time scrubber, and a ready-to-activate Telegram webhook (`POST /api/telegram/webhook`). |

---

## Access control and security

ParkAhead applies least-privilege access at both the cloud layer and the app API layer.

- **Cloud layer (Azure RBAC and Managed Identity):** Compute services (Azure Functions, Synapse, Data Factory, and Azure ML) connect to ADLS Gen2 via Managed Identity with container-scoped RBAC and `allowSharedKeyAccess: false`. All cloud setup lives in [Azure Bicep](azure/infra/main.bicep), tracks alerts in Azure Monitor, and deploys from GitHub Actions with passwordless OIDC.
- **App roles (Guest, User, and Admin):** Public visitors (`Guest`) can view the live Singapore map right away with no sign-up. A free account (`User`) stores a `PBKDF2-HMAC-SHA256` hash in ADLS Gen2 and issues a 12-hour signed `HMAC-SHA256` Bearer token. That token grants access to forecasts, site details, filters, Compare, Saved Places, and island-wide JSON/CSV exports. `Admin` accounts add the `Insights` MLOps view, user directory, and manual ops triggers.

---

## Model benchmarks

All live metrics below come from Azure ML run `hdb-compare-20261128T003904` (version `43fc6c67-f0be-4d8a-9f66-521c7f556448`). Splits follow time order across `1,540` active car parks: `892,967` train rows, `225,741` validation rows, and `208,878` unseen test rows. Only the training split excludes `23` `constant_full` and `21` `constant_empty` sensors.

### Paired validation gate (`+1h`, full-island cohort)

| Candidate / baseline | Val MAE (pp) | Val RMSE (pp) | Test MAE (pp) | Test lots MAE |
| :--- | :---: | :---: | :---: | :---: |
| **LightGBM v2 (27 features, active)** | **2.5743** | **5.5622** | **2.5896** | **5.23 lots** |
| HistGradientBoostingRegressor (27 features) | 2.7075 | 5.7924 | 2.7189 | 5.61 lots |
| Incumbent LightGBM v1 (14 features, 200-cohort) | 2.8690 | 6.0825 | N/A | N/A |
| Persistence baseline (`y_hat = occ_t`) | 3.5250 | 6.9128 | 3.4880 | 8.70 lots |
| Weekly persistence (`occ_{t-167h}`) | 4.1464 | 8.1045 | 4.2752 | 11.12 lots |

LightGBM v2 reduced paired full-island validation MAE by **10.27%** against v1 and also beat v1 on the legacy 200-carpark test slice (`3.4686 pp` vs `3.4955 pp`).

### Multi-horizon accuracy and P10 to P90 calibration (test week)

| Horizon | LightGBM MAE | Persistence MAE | $R^2$ | Lots MAE | Empirical `P10`-`P90` coverage (target 80%) | Mean band width |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`+1h`** | **2.59 pp** | 3.49 pp | 0.9432 | 5.23 lots | **79.53%** | 9.17 pp |
| **`+2h`** | **3.45 pp** | 5.57 pp | 0.9185 | 7.51 lots | **79.79%** | 12.24 pp |
| **`+3h`** | **4.01 pp** | 7.46 pp | 0.9011 | 9.06 lots | **79.73%** | 15.07 pp |

### Multi-vehicle models and spatial v3 ablation

All vehicle types share the same 7-week Singapore archive (`2026-09-21` to `2026-11-08`). Each run uses four train weeks, one validation week, and one test week.

| Vehicle type / experiment | Active EPS cohort | Features | Test `+1h` MAE | Test `+2h` / `+3h` | Lots MAE | Test $R^2$ | Gain vs persistence | `P10`-`P90` coverage | NEA rain gain |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Car (`C`) LightGBM v2 (active)** | `1,540` | `27` | **2.59 pp** | 3.45 / 4.01 pp | 5.23 lots | 0.9432 | **+25.8%** | 79.5% | 0.01% |
| Car (`C`) spatial v3 ablation *(archived)* | `1,540` | `31` | 2.59 pp (`2.5908`) | N/A | 5.23 lots | 0.9431 | +25.7% | N/A | N/A |
| **Motorcycle (`Y`) LightGBM (`0519ffc5`)** | `10 / 208` (`4.8%`) | `27` | **1.97 pp** | 1.75 / 1.94 pp | 0.84 lots | 0.9668 | -25.6% | 96.0% | **3.43%** |
| **Heavy (`H`) LightGBM (`0519ffc5`)** | `4 / 210` (`1.9%`) | `29` | **8.15 pp** | 8.21 / 8.51 pp | 6.54 lots | 0.1186 | **+39.2%** | 86.3% | 0.31% |

Three empirical findings shaped the live serving behavior:

1. **Honest spatial v3 gate:** Adding nearest-station rain and neighbor spillover (`31` features, run `hdb-compare-20261201T081615`) scored `2.5755 pp` Val MAE versus `2.5743 pp` for v2. Because it did not beat the simpler `27`-feature model, the gate kept v2 active and archived v3.
2. **Multi-vehicle sensor audit:** Most Motorcycle (`Y`) sites (`95.2%`: `140` fixed season counters, `23` always full, `33` always empty) and Heavy (`H`) sites (`98.1%`: `193` always full, `9` always empty, `3` static season) have no live hourly gantry feed. The app labels those sites `Season lot` instead of showing fake forecasts.
3. **Vehicle-specific trends:** Active Heavy (`H`) sites (`Q8`, `Q88`, `BM6`, `U11`) cut test MAE by **+39.2%** over persistence using `29` features. Motorcycle (`Y`) trees gave **3.43%** feature gain to NEA rain (versus `0.01%` for cars). Even so, persistence stayed strong on the test week (`1.57 pp`) because 9 of the 10 live `Y` counters shift only a few times a week.

---

## REST API reference

Base URL: `https://func-hdb-parking-hyh8ghazbjgzfnab.eastasia-01.azurewebsites.net/api`

Read endpoints return weak HTTP `ETag` headers and support conditional requests (`If-None-Match` returning `304 Not Modified`) backed by bounded in-memory caching. Authenticated routes accept `Authorization: Bearer <token>` or `X-API-Key: <token>`.

| Method | Endpoint | Access | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | Live feed freshness, forecast status, weather summary, and active model metadata |
| `POST` | `/auth/register`, `/auth/login` | Public | Create an account or sign in to get a 12-hour session token |
| `GET` | `/auth/status` | User (12-hour token) | Verify active token validity, role, and remaining session seconds |
| `GET` | `/carparks` | Public / User | Without a token, returns live counts for the public map. With a token, adds `+1h/+2h/+3h` forecasts, `P10`-`P90` bands, and full filters (`q`, `lot_type=C\|Y\|H`, `sheltered_only`, `min_gantry_height`, `free_parking_only`, `night_parking_only`, `bbox`) |
| `GET` | `/carparks/{id}` | User (12-hour token) | Single car park detail with TreeSHAP `explanation`, `lots_by_type` (`Y`/`H`), and `data_quality_detail` |
| `GET` | `/carparks/{id}/history` | User (12-hour token) | Hourly availability series up to 168 hours (`hours=12\|24\|48`, `lot_type=C\|Y\|H`), live predicted-vs-actual overlay, and preserved missing-hour gaps |
| `GET` | `/carparks/{id}/forecast` | User (12-hour token) | Multi-horizon forecast, `P10`-`P90` band, TreeSHAP factors, and weather summary |
| `GET` | `/alternatives` | User (12-hour token) | Nearby higher-availability car parks within `radius_m` (stuck sensors excluded by default) |
| `GET` | `/summary` | User (12-hour token) | Island-wide live KPIs, NEA rainfall, sensor quality counts, 24-hour trend, and Synapse Gold analytics |
| `GET` | `/model-health` | User (12-hour token) | Active Car (`C`) and auxiliary (`Y`/`H`) benchmarks, feature importance scores, and 3-tier rolling 24-hour PSI drift report |
| `GET` | `/traffic` | User (12-hour token) | Live LTA `v4/TrafficSpeedBands` congestion summary, road segments, `TrafficIncidents`, and taxi density |
| `GET` | `/urban-analytics` | User (12-hour token) | Cruising hotspots, EV charger siting, land capacity audit, surge-pricing relief pairs, commercial fleet KPIs, and IoT maintenance queue |
| `GET` | `/bulk/export` | User (12-hour token) | Full-island car park and forecast export (`?format=json` or `?format=csv`) |
| `GET` | `/console/users` | Admin (RBAC) | Sanitized directory of registered accounts (excludes password hashes) |
| `POST` | `/console/ops/infer-batch`, `/console/ops/evaluate-drift` | Admin (RBAC) | Trigger multi-vehicle batch scoring or drift checks from the admin panel |
| `POST` | `/ops/infer-batch`, `/ops/evaluate-drift` | Function Key | Orchestrated triggers called by Azure services for hourly scoring and daily drift checks |
| `POST` | `/telegram/webhook` | Webhook Secret | Telegram bot webhook supporting `/start` and `/park <landmark/area> [sheltered] [1h\|2h\|3h] [cheap]` |

---

## Quick start

### Prerequisites

- Python `3.11` or `3.12` for backend unit tests and linting.
- Node.js `20+` and npm for the ParkAhead web app.
- Azure CLI with Bicep (`az bicep install`) for cloud checks or deploys.
- Docker Desktop (optional, only for the legacy local PySpark pipeline).

### 1. Run backend and ML tests

Install the package with dev and ML extras before pushing changes. The suite checks data ingestion, `enrichment.py` byte parity, 24-hour PSI drift, RBAC sessions, and TreeSHAP helpers.

```bash
pip install -e ".[dev,ml]"
pytest -q
ruff check src azure/functions azure/ml
```

All `95` Python unit tests in `tests/` (including `23` in `test_azure_functions.py` and `5` in `test_bulk_auth.py`) should pass. Ruff should exit with code `0`.

### 2. Run the ParkAhead web app locally

Install web packages with `npm ci` to test the visit planner, HDB fee rules, and landmark index before starting Vite.

```bash
cd web
npm ci
npm test
npm run dev
```

Run TypeScript checks and build the production PWA bundle into `web/dist`:

```bash
cd web
npm run build
```

### 3. Check Azure Bicep templates

Build and lint the Bicep files before running `what-if` on `rg-hdb-parking`. This keeps cloud changes safe and repeatable.

```bash
az bicep build --file azure/infra/main.bicep --outfile /tmp/main.json
az bicep lint --file azure/infra/main.bicep
az deployment group what-if -g rg-hdb-parking --template-file azure/infra/main.bicep --parameters azure/infra/main.bicepparam
```

### 4. Refresh the HDB postal index (optional)

The postal index in `web/src/data/hdb-blocks.json` comes from the [HDB Existing Building dataset](https://data.gov.sg/datasets/d_16b157c52ed637edd6ba1232e026258d/view) (accessed December 1, 2026 under the [Singapore Open Data Licence](https://data.gov.sg/open-data-licence)). Rebuild it from a newer GeoJSON file with:

```bash
python scripts/build_hdb_block_index.py <geojson-path>
```

---

## Azure deployment and MLOps

Run these PowerShell scripts from the repository root on Windows to deploy code updates or launch on-demand Azure ML training jobs.

| Component | PowerShell command |
| :--- | :--- |
| **Deploy Azure Functions** | `.\azure\scripts\deploy_functions.ps1` |
| **Train Car (`C`) LightGBM v2 on Azure ML** | `.\azure\scripts\run_aml_train_compare.ps1 -CodeVersion 5` |
| **Train Motorcycle (`Y`) & Heavy (`H`) on Azure ML** | `.\azure\scripts\run_aml_train_aux.ps1 -CodeVersion 2` |
| **Sync historical NEA rainfall** | `python .\azure\scripts\sync_nea_rainfall.py` |
| **Deploy ParkAhead PWA to SWA** | `npx --yes @azure/static-web-apps-cli deploy .\web\dist --deployment-token $env:SWA_TOKEN --env production` |

Opt-in deploy jobs in [.github/workflows/ci.yml](.github/workflows/ci.yml) use `AZURE_STATIC_WEB_APPS_API_TOKEN` for the web app and passwordless OIDC (`AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`) scoped to `main` and `rg-hdb-parking`.

---

## Repository layout

```text
parkahead/
├── .github/workflows/ci.yml   # Python tests, Ruff, Vite PWA build, Bicep lint, opt-in OIDC deploy
├── azure/
│   ├── adf/                   # ADF lakehouse ETL, MLOps drift gate, and daily schedule JSONs
│   ├── functions/             # Azure Functions Python v2 ingestion, inference, RBAC auth, and HTTP API
│   ├── infra/                 # Azure Bicep IaC (main.bicep, main.bicepparam, monitoring module)
│   ├── ml/                    # Azure ML v2 trainers, enrichment parity module, daily Silver compactor
│   ├── scripts/               # PowerShell & Python scripts for deployment, training, and NEA sync
│   └── synapse/sql/           # Synapse Serverless SQL CETAS analytics queries
├── docs/assets/               # Dual-theme ParkAhead wordmark SVGs and architecture diagram
├── scripts/                   # Local pipeline utilities and HDB postal index builder
├── sql/                       # Synapse smoke views and Managed Identity credential scripts
├── src/hdb_parking/           # Local-first ingestion, validation, PySpark ETL, and ML package
├── tests/                     # 95 Python tests (local pipeline + Azure Functions, ML, and RBAC auth)
└── web/                       # ParkAhead React 18 + TypeScript + Vite + Leaflet PWA (12 unit tests)
```

---

## Limitations and data sources

- **Statistical estimates, not reservations:** Forecasts (`+1h`, `+2h`, `+3h`) and `P10` to `P90` bands use past demand, holidays, and rain. They cannot predict sudden gate closures or unplanned local events.
- **Rule-based fee estimates:** Cost estimates follow published [HDB short-term parking charges](https://www.hdb.gov.sg/car-parks/shortterm-parking/short-term-parking-charges) (Car `S$0.60/30m` standard, `S$1.20/30m` Central peak, `S$5.00` overnight cap; Motorcycle `S$0.65/session`; Heavy `S$1.20/30m`), HDB catalog rules, and MOM holidays. Central Area detection uses a map bounding box rather than the HDB site code list, so border sites can differ from actual gantry rates.
- **Road routing ETA:** Drive time and road distance come from public [OSRM](https://project-osrm.org/) routing without live traffic delays. If OSRM is unreachable, the app falls back to urban speed estimates.
- **Sensor quality and static counters:** Car (`C`) sites stuck at 0% or 100% for 48+ hours in a 72-hour window are flagged (`constant_full` or `constant_empty`). ParkAhead excludes them from training and backups, and hides them by default in Explore. Static season counters in `Y` and `H` show `Season lot`.
- **Telegram companion setup:** `POST /api/telegram/webhook` is live. It sends replies once `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` are set in Azure Functions App Settings.

Official data and map providers:

- HDB Carpark Availability, Carpark Information, and Existing Building footprints via [data.gov.sg](https://data.gov.sg/).
- Live road speed bands and traffic incidents via [LTA DataMall](https://datamall.lta.gov.sg/).
- Singapore Taxi Availability and 5-minute NEA Rainfall via [api.data.gov.sg](https://api.data.gov.sg/).
- Public holidays via the [Ministry of Manpower (MOM)](https://www.mom.gov.sg/employment-practices/public-holidays).
- Map tiles by [OneMap SLA Singapore](https://www.onemap.gov.sg/) and road routing by [OSRM](https://project-osrm.org/).

## License

Released under the [MIT License](LICENSE). Community participation follows the [Code of Conduct](CODE_OF_CONDUCT.md).
