/**
 * Read a setting on the server (process.env.NAME) or in the browser
 * (import.meta.env.VITE_NAME). Written without the `process` global so the
 * same modules type-check in the Vite app build.
 */
export function readEnv(name: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const fromNode = proc?.env?.[name];
  let fromVite: string | undefined;
  try {
    fromVite = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.[`VITE_${name}`];
  } catch {
    fromVite = undefined;
  }
  const v = (fromNode ?? fromVite)?.trim();
  return v ? v : undefined;
}
