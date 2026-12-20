/** Page events for the full link snapshot and requests to resend it (design §11.1). */
export const THREAD_LINKS_EVENT = "codexhost:thread-links";
export const THREAD_LINKS_REQUEST_EVENT = "codexhost:thread-links:request";

/** The plugin id: the provider of the page events (§11.1) and of the hand-overs registered with the host (§11.6). */
export const LINK_PROVIDER = "relay-baton" as const;

export type RelayThreadLinkEndpointV1 = {
  harnessId?: string;
  title?: string;
  updatedAtMs?: number;
  status: "running" | "waiting" | "idle" | "unknown";
};

export type RelayThreadLinksV1 = {
  version: 1;
  provider: "relay-baton";
  kind: "handoff";
  links: { target: string; source: string; createdAtMs: number }[];
  endpoints: Record<string, RelayThreadLinkEndpointV1>;
};

/** Without `provider`, every provider is asked to resend; with it, only that provider. */
export type RelayThreadLinksRequestV1 = { version: 1; provider?: string };
