import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  allowedDevOrigins: ["127.0.0.1"],
  devIndicators: false,
  transpilePackages: ["agent-loop-dsl"],
  serverExternalPackages: [
    "quickjs-wasi",
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-codemode",
    "@earendil-works/pi-coding-agent",
  ],
  outputFileTracingExcludes: {
    "*": [
      "node_modules/quickjs-wasi/**",
      "node_modules/@earendil-works/**",
    ],
  },
};

export default nextConfig;
