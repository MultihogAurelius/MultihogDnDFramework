# Security Policy

## Deployment Model & Scope

Multihog Standalone is a **local-first, single-user application** intended to run on `localhost` (or behind your own private VPN / authenticated reverse proxy). It is **not** designed or hardened to be exposed directly to the public internet or operated as a multi-tenant public server.

### Supported Versions
Only the latest commit on the default branch (`main`) is supported. Older commits and third-party forks are not patched.

### What Is In Scope
Genuine security boundaries that put a local user at risk:
- **Credential / API key leakage** (e.g., keys echoed into logs, exports, browser telemetry, or routed to unauthorized hosts)
- **Arbitrary file read/write or path traversal** escaping intended data/storage directories
- **Remote Code Execution (RCE)** or command injection in the local server runtime
- **Stored or reflected XSS** triggered by importing untrusted data (e.g., lorebooks, maps, chat exports, or third-party assets)
- **SSRF / saved-profile URL boundary bypasses**

### What Is Out of Scope
Reports covering the following will be closed without action:
- Exposure of an unauthenticated instance directly to the public internet
- Missing HTTPS, HSTS, or rate-limiting on `localhost`
- Self-XSS (e.g., pasting malicious code into your own Custom CSS or local config)
- Denial of service / resource exhaustion against your own local machine
- LLM prompt injections, jailbreaks, or model outputs
- Automated scanner dumps or AI-generated reports without a clear, reproducible Proof of Concept

## Reporting a Vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Use GitHub's **Private Vulnerability Reporting** feature:
1. Go to the repository's **Security** tab.
2. Click **Report a vulnerability**.
3. Include the affected component, exact reproduction steps, a working Proof of Concept, and the concrete impact under the local-user threat model above.

## Expectations & Bounties

This is an independent, unpaid open-source project. There is **no bug bounty program** and **no guaranteed SLA** for response or fix times. Legitimate, well-documented reports will be triaged and patched on a best-effort basis.
