import type { DesktopDefine } from "../host/types.js";
import { activateFrontend } from "../web/activation.js";

declare const define: DesktopDefine;

define({
  activate(api) {
    return activateFrontend(api, "desktop", (region) => {
      const parent = region.ownerDocument.body;
      if (!parent) return;
      api.dom.mount(region, parent);
      return region.isConnected ? () => region.remove() : undefined;
    });
  },
});
