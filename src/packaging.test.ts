/// <reference types="node" />
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const tauriDir = resolve(import.meta.dirname, "../src-tauri");
const conf = JSON.parse(readFileSync(resolve(tauriDir, "tauri.conf.json"), "utf8"));

describe("tauri bundle metadata", () => {
  it("declares the release targets and package metadata", () => {
    expect(conf.version).toBe("0.1.0");
    expect(conf.identifier).toBe("dev.goldenbranch.ggit");
    const b = conf.bundle;
    expect(b.targets).toEqual(["app", "dmg", "deb", "appimage"]);
    expect(b.category).toBe("DeveloperTool");
    expect(b.license).toBe("GPL-3.0-only");
    expect(b.licenseFile).toBe("../LICENSE");
    expect(b.homepage).toBe("https://github.com/altindalorcun/ggit");
    expect(b.publisher).toBe("ggit contributors");
    expect(b.copyright).toBe("© 2026 ggit contributors");
    expect(b.shortDescription).toBe("A desktop Git client");
    expect(b.macOS.minimumSystemVersion).toBe("12.0");
    expect(b.linux.deb.depends).toContain("git (>= 1:2.30)");
    expect(b.linux.deb.section).toBe("vcs");
    expect(b.linux.appimage.bundleMediaFramework).toBe(false);
  });

  it("ships every listed icon, with a 512x512 icon.png", () => {
    for (const icon of conf.bundle.icon as string[]) {
      expect(existsSync(resolve(tauriDir, icon)), icon).toBe(true);
    }
    const png = readFileSync(resolve(tauriDir, "icons/icon.png"));
    expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");
    expect(png.readUInt32BE(16)).toBe(512);
    expect(png.readUInt32BE(20)).toBe(512);
  });
});
