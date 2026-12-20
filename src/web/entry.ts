import type { WebApi } from "../host/types.js";
import { activateFrontend } from "./activation.js";

export function activate(api: WebApi): () => void {
  return activateFrontend(api, "web", (region) => {
    const slot = api.dom.mount("app");
    if (!slot) return;
    slot.container.append(region);
    return () => slot.dispose();
  });
}
