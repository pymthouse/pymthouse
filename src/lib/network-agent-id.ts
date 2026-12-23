/**
 * Subject ids of network agents: `agent:<32 hex>`, from the agent's public key
 * (network-agent-register.ts). An agent proves a key, not a person or an
 * account, so it never gets included credit and spends only prepaid credit.
 */
const NETWORK_AGENT_ID = /^agent:[0-9a-f]{32}$/i;

export function networkAgentExternalUserId(fingerprint: string): string {
  return `agent:${fingerprint}`;
}

/** Accepts the bare id or its `owner:` wire form. */
export function isNetworkAgentExternalUserId(subject: string): boolean {
  return NETWORK_AGENT_ID.test(subject.trim().replace(/^owner:/, ""));
}
