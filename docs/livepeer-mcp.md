# Livepeer MCP

User-scoped MCP on PymtHouse (`GET/POST /api/v1/mcp`). Auth with the caller’s own credential; network tools read the network's discovery.

| Mode | Where |
| --- | --- |
| **Hosted** | `/api/v1/mcp` — network capabilities, discovery profiles, orchestrator query, `create_signer_session` |
| **Local** | [`livepeer-python-gateway/examples/comfypeer-mcp`](https://github.com/livepeer/livepeer-python-gateway) — same + `run_capability` / `start_stream` / `call_live_runner` |

## Auth

| Scheme | Credential |
| --- | --- |
| `Bearer` | User API key (`pmth_…` / `app_…_…`) or developer/end-user JWT |
| `Basic` | App M2M `m2m_…:client_secret` (linked via `m2m_oidc_client_id` only) |

`create_signer_session` with M2M Basic requires `sign:job` on both the M2M client and the public app client (same gates as OIDC `client_credentials` owner `sign:job`).

OIDC user JWTs from DCR / device login expire in **1 hour** by default (`OIDC_ACCESS_TOKEN_TTL_SECONDS`). MCP clients should use the rotating **refresh token** (default **90 days**, `OIDC_REFRESH_TOKEN_TTL_SECONDS`; grant/session follow refresh). Do not mint day-long access tokens. Signer session JWTs from `create_signer_session` stay **5 minutes**.

No platform-fixed M2M behind the MCP. `query_orchestrators` and `get_discovery_freshness` read the network's discovery at `DISCOVERY_URL` (the signer's `/discover-orchestrators`; without it, the client signer's own). `query_orchestrators` takes `capabilities` and `top_n`, and answers `results` keyed by each requested capability: the orchestrators whose runners offer it, most free capacity then cheapest first, with `mode`, `capacity_available`, `price_usd` and `price_unit`. `get_discovery_freshness` gives orchestrator and runner counts and the newest and oldest `last_seen`. `list_capabilities` lists every capability discovery offers now; every app sees the whole network.

```bash
curl -s "$NEXTAUTH_URL/api/v1/mcp" | jq .
# MCP client: Authorization: Bearer <api-key-or-jwt>
```

Tools: `livepeer_mcp_info`, `list_capabilities`, `list_discovery_profiles`, `query_orchestrators`, `get_discovery_freshness`, `create_signer_session`.

Local execution client adds Storyboard-aligned network verbs: `run_capability`, `start_stream` / `write_stream_control` / `stop_stream`, `call_live_runner`.
