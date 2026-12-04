// @lovable.dev/vite-tanstack-config already includes the following — do NOT add them manually
// or the app will break with duplicate plugins:
//   - TanStack devtools (dev-only, first), tanstackStart, viteReact, tailwindcss, tsConfigPaths,
//     nitro (build-only using cloudflare as a default target), VITE_* env injection, @ path alias,
//     React/TanStack dedupe, error logger plugins, and sandbox detection (port/host/strictPort).
// You can pass additional config via defineConfig({ vite: { ... }, etc... }) if needed.
import { defineConfig } from "@lovable.dev/vite-tanstack-config";

// Extra Wrangler settings merged into the generated .output/server/wrangler.json.
// (Passed through by Nitro at build time; the config helper's TS type is narrower.)
const cloudflare = {
  deployConfig: true,
  nodeCompat: true, // enables nodejs_compat: node:crypto, Buffer, process.env
  wrangler: {
    // Must match the Worker's name in the Cloudflare dashboard
    // (Workers & Pages → your Worker). Change it here if yours differs.
    name: "glitchloungesystem",
    // Keep Variables you typed into the dashboard when redeploying.
    keep_vars: true,
    observability: { enabled: true },
  },
} as { nodeCompat?: boolean; deployConfig?: boolean };

export default defineConfig({
  // Cloudflare Workers deployment. The build (`npm run build`) writes
  // .output/server/wrangler.json (+ .wrangler/deploy/config.json) so that
  // `npx wrangler deploy` works with no hand-written config.
  nitro: {
    preset: "cloudflare-module",
    cloudflare,
  },
  tanstackStart: {
    // Redirect TanStack Start's bundled server entry to src/server.ts (our SSR error wrapper).
    // nitro/vite builds from this
    server: { entry: "server" },
  },
});
