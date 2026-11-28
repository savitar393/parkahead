# Contributing to ParkAhead (HDBParkingLot)

Contributions, bug reports, and architecture improvements are welcome. Please review the guidelines below before opening a pull request.

## Development Workflow

1. Fork the repository and create a feature branch from `main`.
2. Keep changes focused, modular, and backed by tests.
3. Never commit secrets, `.env` files, storage keys, function keys, or local build artifacts (`dist/`, `*.tsbuildinfo`, `__pycache__/`).

## Verification Checklist

Run the local checks that match GitHub Actions CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) before submitting a PR:

### Backend & ML (`src/`, `azure/functions/`, `azure/ml/`)

```bash
pip install -e ".[dev,ml]"
pytest -q
ruff check src azure/functions azure/ml
```

If you modify `enrichment.py`, keep `azure/functions/enrichment.py` and `azure/ml/enrichment.py` byte-for-byte identical. CI fails immediately if train/serving feature parity drifts.

### Frontend (`web/`)

```bash
cd web
npm ci
npm run build
```

Verify that `web/dist/` includes `manifest.webmanifest`, `sw.js`, `icon.svg`, and `staticwebapp.config.json`.

### Infrastructure (`azure/infra/`, `azure/adf/`)

```bash
az bicep build --file azure/infra/main.bicep --outfile /tmp/main.json
az bicep lint --file azure/infra/main.bicep
az bicep build-params --file azure/infra/main.bicepparam --outfile /tmp/main.parameters.json
```

## Pull Request Expectations

- Describe the motivation, behavioral changes, and how you verified them.
- Distinguish verified live test output from proposed changes.
- Follow the [Code of Conduct](CODE_OF_CONDUCT.md).
