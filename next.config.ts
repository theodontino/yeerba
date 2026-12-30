import type { NextConfig } from "next";
// Do not start a previously restricted installation with broader access.
for (const value of [process.env.STUDENT_TRACK_EDITION, process.env.NEXT_PUBLIC_STUDENT_TRACK_EDITION]) {
  if (value !== undefined && value !== "full") {
    throw new Error("叶儿粑仅支持 Mac 完整版。请检查旧版发行配置。");
  }
}

const nextConfig: NextConfig = {
  ...(process.env.ST_NEXT_DIST_DIR ? { distDir: process.env.ST_NEXT_DIST_DIR } : {}),
  env: {
    // Fixed marker read by the Mac offline installer.
    NEXT_PUBLIC_STUDENT_TRACK_EDITION: "full",
  },
  serverExternalPackages: ["@libsql/client"],
  experimental: {
    // 课后报告通常是一批 PDF；proxy 默认只缓存 10MB，会截断 multipart body。
    proxyClientMaxBodySize: "100mb",
  },
  turbopack: {
    ignoreIssue: [
      {
        path: "**/next.config.ts",
        title: "Encountered unexpected file in NFT list",
      },
    ],
  },
  outputFileTracingExcludes: {
    "/*": [
      "./archives/**/*",
      "./coverage/**/*",
      "./data/**/*",
      "./docs/**/*",
      "./e2e/**/*",
      "./playwright-report/**/*",
      "./scripts/**/*",
      "./src/tests/**/*",
      "./test-results/**/*",
      "./dev.db",
      "./prisma/dev.db",
      "./*.tsbuildinfo",
    ],
  },
};

export default nextConfig;
