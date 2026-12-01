<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/parkahead-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/parkahead-wordmark-light.svg">
    <img alt="ParkAhead: Singapore HDB Parking Forecast and Lakehouse" src="docs/assets/parkahead-wordmark-light.svg" width="540">
  </picture>

  <p>
    <strong>English</strong> · <a href="README.id.md">Bahasa Indonesia</a>
  </p>

  <p>
    <a href="https://github.com/savitar393/parkahead/actions/workflows/ci.yml"><img src="https://github.com/savitar393/parkahead/actions/workflows/ci.yml/badge.svg" alt="CI/CD Status"></a>
    <img src="https://img.shields.io/badge/python-3.11%20%7C%203.12-3776AB?logo=python&logoColor=white" alt="Python 3.11 | 3.12">
    <img src="https://img.shields.io/badge/React-18%20%C2%B7%20TypeScript%20%C2%B7%20Vite-61DAFB?logo=react&logoColor=0B1120" alt="React 18 TypeScript Vite">
    <img src="https://img.shields.io/badge/LightGBM-v2%20%C2%B7%2027%20features-4ADE80?logoColor=0B1120" alt="LightGBM v2">
    <img src="https://img.shields.io/badge/Azure-Serverless%20Lakehouse-0078D4?logo=microsoftazure&logoColor=white" alt="Microsoft Azure">
  </p>

  <p>
    <a href="https://green-flower-0c6bb4600.4.azurestaticapps.net"><img src="https://img.shields.io/badge/Live%20App-ParkAhead%20PWA-BEF264?labelColor=0B1120" alt="Live ParkAhead PWA"></a>
    <a href="azure/infra/main.bicep"><img src="https://img.shields.io/badge/IaC-Azure%20Bicep-0089D6" alt="Azure Bicep IaC"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
    <a href="CODE_OF_CONDUCT.md"><img src="https://img.shields.io/badge/Contributor%20Covenant-2.1-4baaaa.svg" alt="Contributor Covenant 2.1"></a>
  </p>
</div>

| Documentation | Quick Links |
| :--- | :--- |
| **Live Web App** | [![ParkAhead PWA](https://img.shields.io/badge/open-ParkAhead%20PWA-BEF264?labelColor=0B1120)](https://green-flower-0c6bb4600.4.azurestaticapps.net) |
| **REST API** | [![Health Check](https://img.shields.io/badge/api-health%20%7C%20carparks%20%7C%20forecast-0284C7)](https://func-hdb-parking-hyh8ghazbjgzfnab.eastasia-01.azurewebsites.net/api/health) |
| **Guides** | [Architecture](#architecture) · [ML Benchmarks](#model-benchmarks) · [API Reference](#rest-api-reference) · [Quick Start](#quick-start) · [Azure IaC](#azure-deployment-and-mlops) |

---

## Overview

**ParkAhead** helps people driving to a scheduled HDB visit choose where to park before they leave. On Home, enter the block’s six-digit postal code (try **460218**, Block 218 in Bedok), choose live availability or a forecast arrival time, and select **Find parking**. The plan shows a first choice and, when available, a backup within 800 m of the block. Each option links to driving directions and the walking route to the building. The distance shown in the app is straight-line distance to the block footprint.

For a community event, select **Plan parking for an event** on Home. Enter the HDB postal code, arrival time in Singapore, and expected number of cars. Share the invitation by link or WhatsApp. Guests can get public transport directions immediately. Within three hours of arrival the invitation looks for the nearest available forecast snapshot within 30 minutes of the event time. It shows car parks with enough estimated spaces for the group and switches to live availability within 15 minutes of arrival. Spaces are estimates and cannot be reserved through the invitation.

The intended contribution to **SDG 11, target 11.6**, is less driving while looking for parking on trips people already make. A pilot with drivers making home visits can measure first-choice parking success, extra distance driven, and time from entering the estate to reaching the block. These outcomes still need field validation. [UN target 11.6](https://sdgs.un.org/goals/goal11)

The postal index contains information from HDB Existing Building accessed on 1 December 2026, made available under the Singapore Open Data Licence. To refresh it, download the GeoJSON and run `python scripts/build_hdb_block_index.py <geojson-path>`. [HDB Existing Building](https://data.gov.sg/datasets/d_16b157c52ed637edd6ba1232e026258d/view) · [Singapore Open Data Licence](https://data.gov.sg/open-data-licence)

The pipeline polls Singapore HDB availability every 5 minutes. It joins temporal features with HDB facility metadata, MOM public holidays, and live NEA rainfall. Azure Functions serves `P10` to `P90` confidence bands and TreeSHAP factor explanations while tracking live accuracy and rolling-24h PSI drift.

### Core Features

- **Event-Driven Medallion Lakehouse (ADLS Gen2):** Polls `api.data.gov.sg` every 5 minutes into Bronze JSON and normalizes Silver records via Event Grid and Storage Queue. Maintains a rolling 169-hour feature cache for Car (`C`) plus a dedicated sidecar cache for Motorcycle (`Y`) and Heavy (`H`), compacts daily live Parquet (`gold/live_incremental/`) without waking Synapse Spark, and archives hourly gzipped LTA traffic snapshots (`bronze/traffic_live/`) for future traffic-aware training.
- **Multi-Vehicle Multi-Horizon LightGBM Ensembles:** Dedicated 9-booster LightGBM bundles predict `+1h`, `+2h`, and `+3h` occupancy with calibrated `P10` to `P90` 80% confidence bands and vectorized TreeSHAP (`pred_contrib=True`) explanations for Car (`C`, `1,540` active carparks), Motorcycle (`Y`, `10` dynamic EPS carparks), and Heavy Vehicle (`H`, `4` dynamic EPS carparks). Static and season-only counters are excluded on the training split and flagged honestly at serving time.
- **Urban Planner and Live LTA Traffic Analytics:** Integrates live LTA DataMall `v4/TrafficSpeedBands` (~12,000 strided road links), live `TrafficIncidents`, and `data.gov.sg` taxi GPS density. Powers an interactive `Traffic` map overlay plus an `Insights -> Urban Planner & Traffic` workbench covering Traffic-to-Parking cruising hotspots, EV Charger Siting (Singapore Green Plan 2030), Land Capacity Audit, Dynamic Surge-Pricing relief pairs, IoT Sensor Maintenance Queue with CSV export, and a transparent Cruising/CO2 scenario simulator.
- **Closed-Loop MLOps and 3-Tier Drift Gate:** Evaluates prospective live MAE/RMSE, rolling 24-hour diurnal-balanced Input PSI, Prediction PSI, and 7-day model age under a 48-hour cooldown guard. Azure Data Factory runs a daily check (`02:30 SGT`) and submits scale-to-zero Azure ML retraining jobs only when triggered.
- **ParkAhead React / PWA Dashboard and Telegram Companion:** Features an interactive OneMap dark map with collapsible sidebars, Markers/Heatmap/Traffic layers, animated `Now -> +1h -> +2h -> +3h` Time-Scrubber, 178 curated Singapore MRT/mall/hospital landmarks, multi-vehicle (`Car C`, `Bike Y`, `Heavy H`) switching, official rule-based HDB Fee Estimator, plain-English `P10` to `P90` Confidence Verdicts (`Safe Bet`, `Filling Risk`, `Likely Full`) with 1-tap `Smart Backup`, live Predicted-vs-Actual 24h/48h overlay, OSRM driving ETA, and a ready-to-activate Telegram webhook (`POST /api/telegram/webhook`).
- **Production Hardening:** Uses passwordless Managed Identity across Azure resources (`allowSharedKeyAccess: false` on ADLS Gen2) and full Azure Bicep IaC. Includes Azure Monitor metric alerts (failed requests, exceptions, 30-minute ingestion stall) and GitHub Actions CI/CD via OIDC Federated Credentials.

---

## Architecture

<div align="center">
  <img src="docs/assets/parkahead-cloud-architecture.png" alt="ParkAhead Cloud and MLOps Architecture on Microsoft Azure" width="100%">
  <p><em>Editable source: <a href="docs/assets/parkahead-cloud-architecture.drawio">docs/assets/parkahead-cloud-architecture.drawio</a></em></p>
</div>

---

## Model Benchmarks

Results below come from the promoted Azure ML run `hdb-compare-20261128T003904` (version `43fc6c67-f0be-4d8a-9f66-521c7f556448`). Chronological splits span `892,967` train, `225,741` validation, and `208,878` test rows across `1,540` active carparks (`23` `constant_full` and `21` `constant_empty` sensors excluded on training data).

### Paired Validation Gate (+1h, Full-Island Cohort)

| Candidate / Baseline | Val MAE (pp) | Val RMSE (pp) | Test MAE (pp) | Available Lots MAE (Test) |
| :--- | :---: | :---: | :---: | :---: |
| **LightGBM v2 (27 features, Promoted)** | **2.5743** | **5.5622** | **2.5896** | **5.23 lots** |
| HistGradientBoostingRegressor (27 features) | 2.7075 | 5.7924 | 2.7189 | 5.61 lots |
| Incumbent LightGBM v1 (14 features, 200-cohort) | 2.8690 | 6.0825 | — | — |
| Persistence Baseline (`y_hat = occ_t`) | 3.5250 | 6.9128 | 3.4880 | 8.70 lots |
| Weekly Persistence (`occ_{t-167h}`) | 4.1464 | 8.1045 | 4.2752 | 11.12 lots |

LightGBM v2 reduced paired full-island validation MAE by **10.27%** against the v1 incumbent and also improved the paired legacy 200-carpark test slice (`3.4686 pp` vs `3.4955 pp`).

### Multi-Horizon Accuracy and `P10`–`P90` Calibration (Unseen Test Week)

| Horizon | LightGBM MAE | Persistence MAE | $R^2$ | Lots MAE | Empirical `P10`–`P90` Coverage (Target 80%) | Mean Band Width |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`+1h`** | **2.59 pp** | 3.49 pp | 0.9432 | 5.23 lots | **79.53%** | 9.17 pp |
| **`+2h`** | **3.45 pp** | 5.57 pp | 0.9185 | 7.51 lots | **79.79%** | 12.24 pp |
| **`+3h`** | **4.01 pp** | 7.46 pp | 0.9011 | 9.06 lots | **79.73%** | 15.07 pp |

### Multi-Vehicle Models and Spatial v3 Ablation

All lot types were evaluated on the same 7-week Singapore archive (`2026-09-21` to `2026-11-08`, chronological 4w train / 1w val / 1w test, static counters excluded strictly on training data):

| Vehicle Lot Type / Experiment | Dynamic EPS Cohort | Features | Test `+1h` MAE | Test `+2h` / `+3h` | Lots MAE | Test $R^2$ | Gain vs Persistence | `P10`–`P90` Cov. | NEA Rain Gain |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Car (`C`) LightGBM v2 (Active)** | `1,540` | `27` | **2.59 pp** | 3.45 / 4.01 pp | 5.23 lots | 0.9432 | **+25.8%** | 79.5% | 0.01% |
| Car (`C`) Spatial v3 Ablation *(Archived)* | `1,540` | `31` | 2.59 pp (`2.5908`) | — | 5.23 lots | 0.9431 | +25.7% | — | — |
| **Motorcycle (`Y`) LightGBM (`0519ffc5`)** | `10 / 208` (`4.8%`) | `27` | **1.97 pp** | 1.75 / 1.94 pp | 0.84 lots | 0.9668 | -25.6% | 96.0% | **3.43%** |
| **Heavy (`H`) LightGBM (`0519ffc5`)** | `4 / 210` (`1.9%`) | `29` | **8.15 pp** | 8.21 / 8.51 pp | 6.54 lots | 0.1186 | **+39.2%** | 86.3% | 0.31% |

Key empirical findings:

- **Honest v3 Spatial Gate:** Adding nearest-station NEA rainfall and neighbor spillover (`31` features, run `hdb-compare-20261201T081615`, Val MAE `2.5755 pp` vs v2 `2.5743 pp`) did not beat the simpler `27`-feature v2 incumbent, so the automated promotion gate kept v2 active and archived v3.
- **HDB Multi-Vehicle Telemetry Audit:** `95.2%` of Motorcycle (`Y`) carparks (`140` frozen mid-level monthly season allocations, `23` constant-full, `33` constant-empty) and `98.1%` of Heavy (`H`) carparks (`193` constant-full, `9` constant-empty, `3` static season) lack live hourly gantry counters. At serving time, static counters are labeled `Static / season lot` instead of generating synthetic forecasts.
- **Vehicle-Specific Physics:** Dynamic Heavy Vehicle (`H`) EPS carparks (`Q8`, `Q88`, `BM6`, `U11`) gained **+39.2%** MAE reduction over persistence using `29` features (+ local rain). Motorcycle (`Y`) models exhibited **3.43%** NEA rainfall gain share (compared with `0.01%` for cars), while persistence remained hard to beat on the test week (`1.57 pp`) because 9 of the 10 dynamic `Y` counters update only a few times per week.

---

## REST API Reference

Base URL: `https://func-hdb-parking-hyh8ghazbjgzfnab.eastasia-01.azurewebsites.net/api`

All public `GET` routes return weak HTTP `ETag` headers and support conditional requests (`If-None-Match` -> `304 Not Modified`) backed by bounded in-memory response caching.

| Method | Endpoint | Auth | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Anonymous | Live freshness age, forecast status, weather snapshot, and active model summary |
| `GET` | `/carparks` | Anonymous | Filtered list with `+1h/+2h/+3h` forecasts and `P10`–`P90` bands (`q`, `lot_type=C\|Y\|H`, `free_parking_only`, `night_parking_only`, `sheltered_only`, `min_gantry_height`, `exclude_constant_full`, bbox) |
| `GET` | `/carparks/{id}` | Anonymous | Single carpark detail including TreeSHAP `explanation`, `lots_by_type` (`Y`/`H` counts + forecasts), and `data_quality_detail` |
| `GET` | `/carparks/{id}/history` | Anonymous | Hourly availability series up to 168 hours (`hours=12\|24\|48`, `lot_type=C\|Y\|H`) with live 24h/48h predicted-vs-actual overlay and exact missing-hour gaps |
| `GET` | `/carparks/{id}/forecast` | Anonymous | Multi-horizon forecast, `P10`–`P90` band, TreeSHAP factors, and weather context |
| `GET` | `/alternatives` | Anonymous | Nearby higher-availability carparks within `radius_m` (excludes stuck sensors by default) |
| `GET` | `/summary` | Anonymous | Island-wide live KPIs, live NEA weather, sensor quality counts, 24h trend, and Synapse Gold analytics |
| `GET` | `/model-health` | Anonymous | Active Car (`C`) + auxiliary (`Y`/`H`) model metadata, multi-horizon benchmarks, gain importances, and 3-tier rolling-24h PSI drift report |
| `GET` | `/traffic` | Anonymous | Live LTA DataMall `v4/TrafficSpeedBands` congestion summary, congested road polylines, `TrafficIncidents`, and island-wide taxi density |
| `GET` | `/urban-analytics` | Anonymous | Planning analytics: traffic-parking cruising hotspots, EV charger siting, land capacity audit, surge-pricing relief pairs, commercial fleet KPIs, and IoT maintenance queue |
| `POST` | `/telegram/webhook` | Webhook Secret | Companion bot webhook supporting `/start` and `/park <landmark/area> [sheltered] [1h\|2h\|3h] [cheap]` |
| `POST` | `/ops/infer-batch` | Function Key | Runs batch scoring across Car (`C`), Motorcycle (`Y`), and Heavy (`H`) models and refreshes `weather/latest.json` |
| `POST` | `/ops/evaluate-drift` | Function Key | Recomputes prospective MAE, rolling-24h PSI, and 3-tier retrain recommendation |

---

## Repository Layout

```text
parkahead/
├── .github/workflows/ci.yml           # CI tests, frontend build, Bicep lint, opt-in OIDC deploy
├── azure/
│   ├── adf/                           # ADF ETL, MLOps drift gate, and daily schedule trigger JSONs
│   ├── functions/                     # Azure Functions Python v2 ingestion, inference, drift, and HTTP API
│   ├── infra/                         # Azure Bicep IaC (main.bicep, main.bicepparam, monitoring module)
│   ├── ml/                            # Azure ML v2 trainer, enrichment parity module, live Silver compactor
│   ├── scripts/                       # PowerShell & Python deployment, training, seeding, and NEA sync scripts
│   └── synapse/sql/                   # Synapse Serverless SQL CETAS analytics queries
├── docs/assets/                       # Dual-theme ParkAhead wordmark SVGs & architecture diagram
├── sql/                               # Synapse smoke views and Managed Identity credential scripts
├── src/hdb_parking/                   # Local-first ingestion, validation, PySpark ETL, and ML package
├── tests/                             # Local pipeline tests + 23 Azure Functions/ML unit tests
└── web/                               # ParkAhead React 18 + TypeScript + Vite + Leaflet + Recharts PWA (12 unit tests)
```

---

## Quick Start

### Prerequisites

- Python `3.11` or `3.12` (for backend tests and linting)
- Node.js `20+` and npm (for the ParkAhead frontend)
- Azure CLI with Bicep (`az bicep install`) for infrastructure validation or deployment
- Docker Desktop (optional, only if running the legacy local PySpark starter pipeline)

### 1. Run Backend & ML Unit Tests Locally

```bash
pip install -e ".[dev,ml]"
pytest -q
ruff check src azure/functions azure/ml
```

Expected verification: all tests in `tests/` pass (including `test_azure_functions.py` parity, rolling-24h PSI, stuck-sensor detection, multi-horizon quantile monotonicity, and TreeSHAP tests) and Ruff exits with `0`.

### 2. Run the ParkAhead Frontend Locally

```bash
cd web
npm ci
npm run dev
```

To create and verify the production PWA bundle:

```bash
cd web
npm run build
```

### 3. Validate Bicep Infrastructure

```bash
az bicep build --file azure/infra/main.bicep --outfile /tmp/main.json
az bicep lint --file azure/infra/main.bicep
az deployment group what-if -g rg-hdb-parking --template-file azure/infra/main.bicep --parameters azure/infra/main.bicepparam
```

---

## Azure Deployment and MLOps

| Component | Command (PowerShell on Windows) |
| :--- | :--- |
| **Deploy Azure Functions** | `.\azure\scripts\deploy_functions.ps1` |
| **Run Azure ML v2 Car Training** | `.\azure\scripts\run_aml_train_compare.ps1 -CodeVersion 5` |
| **Run Azure ML Aux (`Y`/`H`) Training** | `.\azure\scripts\run_aml_train_aux.ps1 -CodeVersion 2` |
| **Sync Historical NEA Rain** | `python .\azure\scripts\sync_nea_rainfall.py` |
| **Deploy ParkAhead to SWA** | `npx --yes @azure/static-web-apps-cli deploy .\web\dist --deployment-token $env:SWA_TOKEN --env production` |

CI/CD manual deployment jobs in [.github/workflows/ci.yml](.github/workflows/ci.yml) use `AZURE_STATIC_WEB_APPS_API_TOKEN` for SWA and passwordless OIDC (`AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`) scoped exclusively to `main` and `rg-hdb-parking`.

---

## Known Limitations and Data Sources

- **Statistical Estimates:** Occupancy forecasts (`+1h`, `+2h`, `+3h`) and `P10`–`P90` bands reflect historical patterns, holidays, and rainfall, not reserved parking slots or temporary barrier closures.
- **Rule-Based HDB Fee Estimates:** Parking charges in the app are calculated from official HDB short-term tariffs (Car `S$0.60/30m` standard, `S$1.20/30m` Central peak, `S$5.00` night cap; Motorcycle `S$0.65/session`; Heavy `S$1.20/30m`), HDB catalog `free_parking`/`night_parking` fields, and MOM holidays. Central Area detection uses an approximate coordinate bounding box rather than HDB's official per-carpark Central Area code list, so boundary carparks may differ from actual gantry tariffs.
- **Road Routing ETA:** Driving duration and road distance in ParkAhead use public OSRM Singapore road routing (not live traffic-adjusted) with an urban-speed fallback if unreachable.
- **Sensor Quality and Multi-Vehicle Telemetry:** HDB Car (`C`) carparks reporting static 0% or 100% occupancy across 48+ hours of a 72-hour window are flagged (`constant_full` / `constant_empty`), excluded from model training and nearby alternatives, and hidden by default in Explore. Roughly 95% of Motorcycle (`Y`) and 98% of Heavy (`H`) carparks report fixed season-parking allocations without live gantry counters and are labeled `Static / season lot`.
- **Telegram Bot Activation:** `POST /api/telegram/webhook` is live and verified, and begins delivering outbound Telegram replies once `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` are configured in Azure Functions App Settings.
- **Official Data Sources:**
  - HDB Carpark Availability & Carpark Information via [data.gov.sg](https://data.gov.sg/)
  - LTA DataMall `v4/TrafficSpeedBands` & `TrafficIncidents` via [LTA DataMall](https://datamall.lta.gov.sg/)
  - Singapore Taxi Availability & NEA 5-Minute Rainfall Readings via [api.data.gov.sg](https://api.data.gov.sg/)
  - Singapore Public Holidays via [Ministry of Manpower (MOM)](https://www.mom.gov.sg/employment-practices/public-holidays)
  - HDB Short-Term Parking Charges via [HDB](https://www.hdb.gov.sg/)
  - Map tiles by [OneMap SLA Singapore](https://www.onemap.gov.sg/) and road routing by [OSRM](https://project-osrm.org/)

## License

Released under the [MIT License](LICENSE). Community participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).
