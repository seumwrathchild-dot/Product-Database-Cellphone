import vinext from "vinext";
import { defineConfig } from "vite";
import hostingConfig from "./.openai/hosting.json";
import { readExecutionProfile } from "./scripts/execution-profile.mjs";
import { configureToolEnvironment } from "./scripts/tool-environment.mjs";
import { sites } from "./scripts/vite/sites-vite-plugin";
import { connectorPreview } from "./scripts/vite/connector-preview-plugin.mjs";

const SITE_CREATOR_PLACEHOLDER_DATABASE_ID =
  "00000000-0000-4000-8000-000000000000";

const { d1, r2 } = hostingConfig;

// macOS Seatbelt blocks FSEvents, so Codex previews need polling for HMR.
const isCodexSeatbeltSandbox = process.env.CODEX_SANDBOX === "seatbelt";
const managedLinux = readExecutionProfile() === "managed-linux";
const aiStudioPreview = Boolean(process.env.APPLET_ID || process.env.APP_URL);

const localBindingConfig = {
  name: "product-database-cellphone",
  main: "./worker/index.ts",
  compatibility_date: "2026-12-19",
  compatibility_flags: ["nodejs_compat"],
  observability: {
    enabled: true,
    traces: {
      enabled: true,
    },
  },
  d1_databases: d1
    ? [
        {
          binding: d1,
          database_name: "product-database-cellphone",
          database_id: "75fb9d37-207a-48c2-8b27-018d9b0609ed",
        },
      ]
    : [],
  r2_buckets: r2
    ? [
        {
          binding: r2,
          bucket_name: "site-creator-r2",
        },
      ]
    : [],
};

export default defineConfig(async ({ command }) => {
  configureToolEnvironment(process.cwd());

  // Wrangler snapshots its log path while the Cloudflare plugin is imported.
  const { cloudflare } = await import("@cloudflare/vite-plugin");
  const devBridgeVars =
    command === "serve" && aiStudioPreview
      ? {
          PRODUCT_PREVIEW_MODE: "ai-studio",
          ...(process.env.PRODUCT_BACKEND_BRIDGE_URL
            ? { PRODUCT_BACKEND_BRIDGE_URL: process.env.PRODUCT_BACKEND_BRIDGE_URL }
            : {}),
          ...(process.env.PRODUCT_BACKEND_BRIDGE_TOKEN
            ? { PRODUCT_BACKEND_BRIDGE_TOKEN: process.env.PRODUCT_BACKEND_BRIDGE_TOKEN }
            : {}),
          ...(process.env.PRODUCT_BACKEND_BRIDGE_TIMEOUT_MS
            ? { PRODUCT_BACKEND_BRIDGE_TIMEOUT_MS: process.env.PRODUCT_BACKEND_BRIDGE_TIMEOUT_MS }
            : {}),
        }
      : undefined;

  return {
    server: {
      ...(managedLinux
        ? { host: "0.0.0.0", allowedHosts: ["terminal.local"] }
        : aiStudioPreview
          ? {
              host: "0.0.0.0",
              allowedHosts: true as const,
              hmr: process.env.DISABLE_HMR !== "true",
            }
          : {}),
      ...(isCodexSeatbeltSandbox
        ? { watch: { useFsEvents: false, usePolling: true } }
        : {}),
    },
    plugins: [
      vinext(),
      sites({ mockAuth: !managedLinux && !aiStudioPreview }),
      connectorPreview(),
      cloudflare({
        viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
        inspectorPort: false,
        config: {
          ...localBindingConfig,
          ...(devBridgeVars ? { vars: devBridgeVars } : {}),
          ...(command === "serve"
            ? {
                services: [
                  {
                    binding: "CONNECTORS",
                    service: "sites-connector-preview",
                    entrypoint: "ConnectorPreview",
                  },
                ],
              }
            : {}),
        },
        ...(command === "serve"
          ? {
              auxiliaryWorkers: [
                {
                  config: {
                    name: "sites-connector-preview",
                    main: "./scripts/connector-preview/worker.mjs",
                    compatibility_date: "2026-05-15",
                  },
                },
              ],
            }
          : {}),
      }),
    ],
  };
});
