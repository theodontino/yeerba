import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";

describe("macOS integration routes", () => {
  it.each(["diarize/tasks", "wecom/handoff", "step-bridge", "system/local-tools", "integrations/wecomcatch/v1/directory"])(
    "keeps /api/%s behind same-origin loopback checks", (path) => {
      const url = "http://127.0.0.1:3000/api/" + path;
      const request = (host: string, origin: string) =>
        proxy(new NextRequest(url, { headers: { host, origin } }));
      expect(request("127.0.0.1:3000", "http://127.0.0.1:3000").headers.get("x-middleware-next")).toBe("1");
      expect(request("127.0.0.1:3000", "http://localhost:3001").status).toBe(403);
      expect(request("example.org", "http://example.org").status).toBe(403);
    },
  );
});
