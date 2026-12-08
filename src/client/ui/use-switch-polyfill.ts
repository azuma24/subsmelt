import { useEffect } from "react";

export function useSwitchPolyfill(): void {
  useEffect(() => {
    if (!("switch" in HTMLInputElement.prototype)) {
      // The polyfill fetches its stylesheet from beside its own file, which the bundle does not keep.
      void import("input-switch-polyfill/input-switch-polyfill.css");
      void import("input-switch-polyfill");
    }
  }, []);
}
