import { useCallback, useEffect, useState } from 'react';

interface ParamsApi {
  getParameters<T extends object = Record<string, unknown>>(): T;
  updateParameters(p: Record<string, unknown>): void;
  onDidParametersChange(cb: (p: Record<string, unknown>) => void): { dispose(): void };
}

/**
 * A window's config, kept in its dockview parameters (saved with the layout).
 * Follows changes made from outside the window too (Claude's configure_window),
 * not only the window's own controls.
 */
export function usePanelCfg<T>(api: ParamsApi, key: string, initial: T): [T, (c: T) => void] {
  const [cfg, setState] = useState<T>(() => ((api.getParameters() as Record<string, unknown>)[key] as T | undefined) ?? initial);
  useEffect(() => {
    const d = api.onDidParametersChange((p) => {
      const v = (p as Record<string, unknown> | undefined)?.[key] ?? (api.getParameters() as Record<string, unknown>)[key];
      if (v !== undefined) setState(v as T);
    });
    return () => d.dispose();
  }, [api, key]);
  const set = useCallback((c: T) => { setState(c); api.updateParameters({ [key]: c }); }, [api, key]);
  return [cfg, set];
}
