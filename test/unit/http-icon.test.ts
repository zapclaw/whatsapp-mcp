import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ICON_PATH } from "../../src/http/app.js";
import { FAVICON_ICO, ICON_PNG } from "../../src/http/icon.js";
import { SERVER_ICONS, SERVER_WEBSITE_URL } from "../../src/server.js";

// The icon the remote endpoint serves is embedded in src/http/icon.ts by `npm run gen:icons`.
// These tests keep the embedded bytes equal to the files in assets/ and check their format.

const asset = (name: string): Buffer => readFileSync(new URL(`../../assets/${name}`, import.meta.url));

describe("the embedded icon", () => {
  it("is exactly assets/icon.png and assets/favicon.ico (run npm run gen:icons after changing them)", () => {
    expect(ICON_PNG.equals(asset("icon.png"))).toBe(true);
    expect(FAVICON_ICO.equals(asset("favicon.ico"))).toBe(true);
  });

  it("is a 256 by 256 PNG", () => {
    expect(ICON_PNG.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(ICON_PNG.subarray(12, 16).toString("latin1")).toBe("IHDR");
    expect(ICON_PNG.readUInt32BE(16)).toBe(256);
    expect(ICON_PNG.readUInt32BE(20)).toBe(256);
  });

  it("has a favicon with the 16, 32 and 48 pixel sizes", () => {
    expect(FAVICON_ICO.readUInt16LE(0)).toBe(0);
    expect(FAVICON_ICO.readUInt16LE(2)).toBe(1);
    const count = FAVICON_ICO.readUInt16LE(4);
    // Each directory entry is 16 bytes from offset 6; its first byte is the width (0 means 256).
    const widths = Array.from({ length: count }, (_, i) => FAVICON_ICO.readUInt8(6 + i * 16));
    expect(widths).toEqual(expect.arrayContaining([16, 32, 48]));
  });
});

describe("serverInfo icons", () => {
  it("name the icon the remote endpoint serves, with its size", () => {
    expect(SERVER_ICONS).toEqual([{ src: `https://mcp.zapclaw.app${ICON_PATH}`, mimeType: "image/png", sizes: ["256x256"] }]);
    expect(SERVER_WEBSITE_URL).toBe("https://zapclaw.app/whatsapp-mcp-server.html");
  });
});
