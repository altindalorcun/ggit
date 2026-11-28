# ggit brand: goldenbranch

## Concept

**A commit graph that grows a golden leaf.**

The mark is drawn as a Git commit graph. On the left is the **main lane**: a straight line ending in a round **commit node** (HEAD of main). On the right is a **branch** that forks off main with a smooth lane change, the same curve ggit uses in its own graph view. Where you would expect a branch's head commit, the branch ends in a **golden leaf** instead. The lane carries on inside the leaf as its vein (negative space).

What it says: main stays neutral and stable, and your work-in-progress branch is the living, golden part. This matches how the product uses color, since gold always marks *your* branch, HEAD, the primary action. The idea has a twig, a fork and a leaf, and nothing else. It does not use the Git diamond, an octopus or any GitKraken-style creature.

On fork vs. fork-and-rejoin: the mark shows the fork only. A merge loop drawn at 16 px turns into an outlined lens, which reads as an eye or a generic leaf. "Fork + leaf" kept its silhouette at every size we tested. Merging can be shown in motion if needed, for example a launch animation where the leaf branch folds back into main.

### Wordmark

`ggit` is custom-drawn from the same primitives as the mark: a round stroke, a circular bowl and quarter-circle terminals. It is not a font, so there is no font dependency or font licence. The wordmark stroke equals the mark stroke (10 units at a 48-unit x-height). The neutral letters carry one gold accent, the **dot of the i**, which is the "golden commit".

## Construction

- Artboard: 96 × 96, 4-unit module. Lane stroke `S = 10`. Commit node radius 12. Lanes 32 units apart.
- Branch: a cubic S-curve, vertical-tangent at the fork, ending on the leaf axis (tilted 14° clockwise).
- Leaf: a vesica (two circular arcs), 42 long × 23 wide. The lane runs 7 units into it. The vein is a tapered knockout (`fill-rule: evenodd`), so it is real negative space and works on any background.
- All geometry comes from `tools/build.py`. Change a constant, re-run it, and every file stays in sync.

## Color tokens

Gold is the only accent. Everything else uses Apple system neutrals.

| Token | Hex | Use | Contrast |
|---|---|---|---|
| `gold-300` | `#EBC266` | Dark-mode **hover** | 10.08:1 on `#1C1C1E` |
| **`gold-400`** | **`#E0B24A`** | **Brand gold. Dark-mode accent** (links, focus, selection, graph HEAD, fill buttons) | 8.62:1 on `#1C1C1E`, 7.06:1 on `#2C2C2E` |
| `gold-500` | `#C99B38` | Dark-mode **pressed** | 6.67:1 on `#1C1C1E` |
| `gold-600` | `#B3822A` | Mark/leaf gold **on light backgrounds** (graphics only, not text) | 3.42:1 on `#FFFFFF`, 3.14:1 on `#F5F5F7` |
| **`gold-700`** | **`#9A6B12`** | **Light-mode accent** (links, text, icons, fill buttons) | 4.68:1 on `#FFFFFF`, 4.30:1 on `#F5F5F7` |
| `gold-750` | `#87600F` | Light-mode **hover** | 5.66:1 on `#FFFFFF` |
| `gold-800` | `#74520D` | Light-mode **pressed** | 7.11:1 on `#FFFFFF` |
| `gold-50` | `#FBF3E0` | Light-mode tint (selected row, chip background). Pair with `gold-800` text | — |
| tint (dark) | `rgba(224,178,74,0.16)` | Dark-mode selection or chip background. Pair with `gold-300` text | — |

**Filled accent buttons**

- Light mode: background `#9A6B12`, label `#FFFFFF` (4.68:1). Hover `#87600F`, pressed `#74520D`.
- Dark mode: background `#E0B24A`, label `#1C1C1E` (8.62:1). Hover `#EBC266`, pressed `#C99B38`. Do not put white text on gold in dark mode.

**Neutrals** (Apple system greys)

| Role | Light | Dark |
|---|---|---|
| Logo ink / primary label | `#1D1D1F` | `#F5F5F7` |
| Window background | `#FFFFFF` / `#F5F5F7` | `#1C1C1E` |
| Raised surface | `#F2F2F7` | `#2C2C2E` |
| Separator | `#E5E5EA` / `#D1D1D6` | `#3A3A3C` / `#48484A` |
| Secondary label | `#6E6E73` | `#8E8E93` / `#AEAEB2` |

On macOS, prefer the native system colors (`NSColor.labelColor` and others) in the UI, and use these hex values as fallbacks for Linux and Windows.

**App icon only:** the graphite base runs from `#2C2C2E` to `#1C1C1E`. The gold gradient runs from `#F3CF74` to `#C9952F` (`#D29E36` at the base). The neutral lane runs from `#FFFFFF` to `#D8D8DE`. Gradients are allowed **only** in the app icon. Logos stay flat.

## Files

| File | What |
|---|---|
| `logo-mark.svg` / `logo-mark-dark.svg` | Symbol for light / dark backgrounds |
| `logo-mark-mono.svg` | Single color, `currentColor` (inline it and set CSS `color`) |
| `logo-wordmark.svg` / `-dark.svg` | Wordmark "ggit" |
| `logo-lockup.svg` / `-dark.svg` | Mark + wordmark, horizontal (primary) |
| `app-icon.svg`, **`app-icon-1024.png`** | macOS icon master: Big Sur+ grid, transparent margins |
| `app-icon-linux.svg`, `app-icon-linux-1024.png`, `-512.png` | Linux / Windows icon (see below) |
| `tray-icon.svg`, `tray-iconTemplate.png` (18 px), `tray-iconTemplate@2x.png` (36 px) | Menu bar / tray template image |
| `logo-*-512.png`, `logo-lockup*-1200.png` | Raster previews for README/docs |
| `preview.html` | Contact sheet on light, dark, grey, gold and busy backgrounds |
| `tools/build.py`, `tools/export.mjs`, `tools/package.json` | Regenerate everything |

Regenerate: `cd assets/brand/tools && npm install && npm run all`. This needs python3 and node, and installs `@resvg/resvg-js` locally only.

## App icons per platform

**macOS (`app-icon-1024.png`).** The file follows Apple's Big Sur+ template: a 1024 canvas, an 824 × 824 continuous-corner body at (100, 100), and a soft drop shadow (y +10, blur 10, 30 % black) in the transparent margin. The body is a superellipse (n = 5), a close match to Apple's shape. macOS does **not** mask app icons, so the squircle must be baked in. That is why this file has it. This is the source for `npx tauri icon`, and it produces the `.icns` correctly.

**Linux and Windows (`app-icon-linux-1024.png`).** These desktops show icons as-is. They do not apply a mask and add their own shadows. With the macOS file you would get a small, framed-looking icon with a doubled shadow. The Linux variant is a plain rounded square that fills 87.5 % of the canvas (64 px margin, 176 px radius). It has no baked shadow and the mark is a little larger. It suits GNOME/KDE launchers and Windows taskbar/Start, which match its size and silhouette.

Suggested Tauri flow:

```sh
npx tauri icon assets/brand/app-icon-1024.png        # writes icons/ (use icon.icns from this run)
npx tauri icon assets/brand/app-icon-linux-1024.png -o /tmp/ggit-icons-linux
# copy the PNGs + icon.ico from /tmp/ggit-icons-linux over the ones in src-tauri/icons, keep icon.icns from run 1
```

If keeping two sources is too much, use `app-icon-1024.png` everywhere. It still looks fine, just a little smaller on Linux and Windows.

**Tray / menu bar.** `tray-iconTemplate*.png` is black + alpha. In Tauri, set `iconAsTemplate: true` so macOS tints it for light and dark menu bars. On Linux and Windows, use a white or black copy that matches the panel.

## Clear space and minimum size

- **Clear space:** `x` = the diameter of the commit node (24 units at 96-unit mark height, ¼ of the mark height). Keep at least `x` free on every side of the mark, lockup or wordmark.
- **Lockup:** the gap between mark and wordmark is fixed at 2 × stroke (20 units). Do not re-space it.
- **Minimum sizes**
  - Mark: 16 px (tested at 16, 24 and 32), 5 mm in print. Below 24 px the leaf vein disappears. That is expected.
  - Lockup: 96 px wide on screen, 25 mm in print. Below that, use the mark alone.
  - Wordmark alone: 48 px wide.

## Do

- Use `logo-*-dark.svg` on dark surfaces and the default files on light ones.
- Use the mono mark (one color, `currentColor`) for single-color jobs: stamps, engraving, embroidery, tray, watermarks.
- Keep gold for the branch, the leaf and the i-dot. Main and the letters stay neutral.
- On photos or busy backgrounds, use the app icon (it has its own container) or put the mark on a solid graphite or white tile.
- Use `gold-700` for accents in light mode and `gold-400` in dark mode.

## Don't

- Don't recolor the main lane gold, or the leaf neutral. The two-tone split *is* the idea. The only exception is fully monochrome use.
- Don't stretch, rotate, mirror or re-tilt the leaf, and don't change the lane spacing.
- Don't add outlines, glows, bevels or gradients to the flat logos.
- Don't place the gold-on-light mark on mid-tone or busy backgrounds without a tile.
- Don't set "ggit" in a live font in place of the wordmark. Don't capitalize it: always lowercase `ggit`.
- Don't use the light accent `gold-600` (`#B3822A`) for text. It passes only as a graphic (3:1).
- Don't pair the mark with the official Git logo or with octopus/kraken imagery.

## Legal

The mark and wordmark are original, built only from geometric primitives. No font files are embedded or required. This is not a trademark clearance. Run a professional trademark search before registering or using the mark commercially.
