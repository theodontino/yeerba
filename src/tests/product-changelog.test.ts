import { describe, expect, it } from "vitest";
import packageMetadata from "../../package.json";
import { PRODUCT_CHANGELOG, STUDENT_TRACK_HISTORY } from "@/lib/product-changelog";

describe("product changelog", () => {
  it("starts with the current application version", () => {
    expect(PRODUCT_CHANGELOG[0]?.version).toBe(packageMetadata.version);
  });

  it("keeps version entries unique and meaningful", () => {
    expect(new Set(PRODUCT_CHANGELOG.map((entry) => entry.version)).size).toBe(PRODUCT_CHANGELOG.length);
    expect(PRODUCT_CHANGELOG.every((entry) => entry.title.trim() && entry.changes.length > 0)).toBe(true);
  });

  it("keeps the prior product history outside the Yeerba version list", () => {
    expect(PRODUCT_CHANGELOG).not.toContainEqual(expect.objectContaining({version: "2.0.0-rc.3"}));
    expect(STUDENT_TRACK_HISTORY[0].version).toBe("2.0.0-rc.3");
  });

  it("folds the 1.2 development snapshots into formal releases", () => {
    expect(STUDENT_TRACK_HISTORY.some((entry) => entry.version.startsWith("1.2.0-beta."))).toBe(false);
    expect(STUDENT_TRACK_HISTORY.some((entry) => entry.version === "1.2.0")).toBe(true);
  });

  it("folds the 1.3 development snapshots into formal releases", () => {
    expect(STUDENT_TRACK_HISTORY.some((entry) => entry.version.startsWith("1.3.0-beta."))).toBe(false);
    expect(STUDENT_TRACK_HISTORY.some((entry) => entry.version === "1.3.0")).toBe(true);
  });
});
