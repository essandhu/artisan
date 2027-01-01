/** Short waits, so that tests are quick. */
export const TIMING = {
  ...{ pollMs: 20, stopGraceMs: 300, retryMs: 10, callMs: 2000, followMs: 100 },
  settleMs: 500,
};
export const SETUP = {
  model: "fake",
  sandbox: {
    source: { kind: "image", name: "fake" } as const,
    resources: { cpus: 1, memoryGb: 1 },
  },
  agentNetwork: {
    allowedHosts: ["agents.example.com"],
    injectedCredentials: [{ name: "model", host: "api.anthropic.com" }],
    canLookUp: true,
  },
  checkNetwork: { allowedHosts: ["checks.example.com"] },
};

/** What an agent's sandbox can reach, and which attempt pays for it. */
export const paidBy = (runId: string, attemptId: string) => ({
  allowedHosts: SETUP.agentNetwork.allowedHosts,
  injectedCredentials: SETUP.agentNetwork.injectedCredentials.map((credential) => ({
    ...credential,
    chargedTo: { runId, attemptId },
  })),
});
