# Security Policy

## Supported Versions

Security fixes are applied directly to the `main` branch and deployed to the active Azure `eastasia` environment.

| Branch / Target | Supported |
| :--- | :---: |
| `main` (Azure Functions v2, ParkAhead PWA, Bicep IaC) | Yes |
| Older local-only snapshots | No |

## Security Architecture Highlights

- **Passwordless Identity Everywhere:** Azure Data Lake Gen2 (`sthdbparking`) disables shared-key access (`allowSharedKeyAccess: false`) and enforces TLS 1.2+. All runtime services (Functions, ADF, Azure ML compute) authenticate via least-privilege Managed Identities.
- **Passwordless CI/CD:** GitHub Actions deployments authenticate to Azure Entra ID via OIDC Federated Identity Credentials scoped strictly to `repo:savitar393/HDBParkingLot:ref:refs/heads/main`, with `Website Contributor` limited to `rg-hdb-parking`.
- **Protected Ops Routes:** Batch inference (`/api/ops/infer-batch`) and drift evaluation (`/api/ops/evaluate-drift`) require Azure Function keys; public routes are strictly read-only.

## Reporting a Vulnerability

If you discover a security vulnerability, credential exposure, or access-control weakness:

1. **Do not** open a public GitHub issue with exploit details or sensitive tokens.
2. Report it privately using GitHub's **Security Advisories** tab (`Security` -> `Report a vulnerability`) on `savitar393/HDBParkingLot`.
3. Include affected files or endpoints, reproduction steps, and potential impact.

Maintainers will acknowledge reports promptly and coordinate remediation before public disclosure.
