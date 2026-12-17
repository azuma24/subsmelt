import { useEffect } from "react";

export function useSwitchPolyfill(): void {
  useEffect(() => {
    if (!("switch" in HTMLInputElement.prototype)) {
      // The polyfill also fetches this stylesheet from beside its own chunk; the build ships a copy there (vite.config.ts).
      void import("input-switch-polyfill/input-switch-polyfill.css");
      void import("input-switch-polyfill");
    }
  }, []);
}
