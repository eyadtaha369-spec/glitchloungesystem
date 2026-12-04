// Server-only. One place that reads configuration (env vars / secrets), so
// the app behaves the same on Node (local dev, café device) and on
// Cloudflare Workers.
//
// - Node / dev:  values come from process.env (.env file via dotenv-cli).
// - Cloudflare:  values set in Workers → Settings → Variables and Secrets
//                arrive as the `env` argument of the Worker's fetch(). The
//                entry (src/server.ts) hands that object to setRuntimeEnv()
//                on every request, and process.env is also populated by the
//                nodejs_compat flag, so either source works.

type EnvBag = Record<string, unknown>;
const RUNTIME_ENV_KEY = "__glitchRuntimeEnv";

export function setRuntimeEnv(env: unknown): void {
  if (env && typeof env === "object") (globalThis as any)[RUNTIME_ENV_KEY] = env as EnvBag;
}

export function readEnv(name: string): string | undefined {
  const fromProcess = typeof process !== "undefined" ? process.env?.[name] : undefined;
  if (typeof fromProcess === "string" && fromProcess !== "") return fromProcess;
  const bag = (globalThis as any)[RUNTIME_ENV_KEY] as EnvBag | undefined;
  const fromRuntime = bag?.[name];
  return typeof fromRuntime === "string" && fromRuntime !== "" ? fromRuntime : undefined;
}

// True for production builds (Cloudflare / Node build), false in `vite dev`.
export function isProduction(): boolean {
  try {
    if ((import.meta as any).env?.PROD) return true;
  } catch { /* import.meta.env unavailable */ }
  return readEnv("NODE_ENV") === "production";
}
