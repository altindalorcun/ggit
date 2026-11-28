#!/usr/bin/env python3
"""Generate all ggit brand SVG masters from one parametric construction.

Run:  python3 assets/brand/tools/build.py
Then: node assets/brand/tools/export.mjs   (PNG exports)

Every shape is computed here, so the mark, wordmark, lockups and icons can
never drift apart. Edit the constants below, re-run, re-export.
"""
import math
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent

# ---------------------------------------------------------------- palette
INK_LIGHT = "#1D1D1F"   # neutral ink on light backgrounds (Apple label)
INK_DARK = "#F5F5F7"    # neutral ink on dark backgrounds
GOLD_ON_LIGHT = "#B3822A"  # gold-600: mark gold on light backgrounds (3.4:1 on #FFF)
GOLD_ON_DARK = "#E0B24A"   # gold-400: brand gold, mark gold on dark
GRAPHITE_TOP = "#2C2C2E"
GRAPHITE_BOTTOM = "#1C1C1E"

# ---------------------------------------------------------------- mark grid
# 96 x 96 artboard, 4-unit module. Two lanes 32 units apart, like a commit
# graph: the main lane ends in a commit node, the branch lane ends in a leaf.
S = 10          # lane stroke weight (also used by the wordmark lockup)
R_NODE = 12     # commit node radius
LANE_MAIN = 32  # x of main lane (before centering)
LANE_BRANCH = 64
NODE_Y = 24
FORK_Y = 80     # where the branch leaves the main lane
TAIL_Y = 86     # bottom end of the main lane (round cap)
LEAF_Y = 46     # leaf base
LEAF_ANGLE = 14 # leaf tilt, degrees clockwise from vertical
LEAF_LEN = 42
LEAF_W = 11.5   # leaf half-width at its widest point
VEIN = 3.0      # midrib knockout width (0 = no vein)
VEIN_FROM = 9   # vein start (units from leaf base)
VEIN_TO = 0.76  # vein end (fraction of leaf length)
LEAF_ENTRY = 7  # how far the lane runs into the leaf (hides the butt end)


def fmt(v):
    s = f"{v:.2f}".rstrip("0").rstrip(".")
    return "0" if s == "-0" else s


def pt(p):
    return f"{fmt(p[0])} {fmt(p[1])}"


def bez(p0, p1, p2, p3, n=40):
    for i in range(n + 1):
        t = i / n
        a = (1 - t) ** 3
        b = 3 * (1 - t) ** 2 * t
        c = 3 * (1 - t) * t ** 2
        d = t ** 3
        yield (a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0],
               a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1])


def mark_geometry(dx=0.0, dy=0.0):
    a = math.radians(LEAF_ANGLE)
    ux, uy = math.sin(a), -math.cos(a)
    nx, ny = -uy, ux
    px, py = LANE_BRANCH + dx, LEAF_Y + dy
    x1 = LANE_MAIN + dx

    def P(t, o):
        return (px + ux * t + nx * o, py + uy * t + ny * o)

    # leaf = vesica (intersection of two equal circles): base B, tip T, pointed both ends
    L, W = LEAF_LEN, LEAF_W
    r = (L * L / 4 + W * W) / (2 * W)
    B, T = P(0, 0), P(L, 0)
    leaf = (f"M{pt(B)}A{fmt(r)} {fmt(r)} 0 0 1 {pt(T)}"
            f"A{fmt(r)} {fmt(r)} 0 0 1 {pt(B)}Z")
    if VEIN:
        # midrib: the branch lane continues through the leaf as a tapered
        # negative-space vein (wide at the base, fine toward the tip)
        w0, w1 = VEIN / 2, VEIN / 6
        a0, a1 = P(VEIN_FROM, -w0), P(L * VEIN_TO, -w1)
        a2, a3 = P(L * VEIN_TO, w1), P(VEIN_FROM, w0)
        leaf += (f"M{pt(a0)}L{pt(a1)}A{fmt(w1)} {fmt(w1)} 0 0 1 {pt(a2)}"
                 f"L{pt(a3)}A{fmt(w0)} {fmt(w0)} 0 0 1 {pt(a0)}Z")
    leaf_outline = []
    for k in range(41):
        t = L * k / 40
        w = math.sqrt(max(r * r - (t - L / 2) ** 2, 0)) - (r - W)
        leaf_outline += [P(t, w), P(t, -w)]
    # branch: S-curve with vertical tangent at the fork, leaf-axis tangent at the end
    b0 = (x1, FORK_Y + dy)
    b1 = (x1, FORK_Y + dy - 18)
    b2 = (px - ux * 12, py - uy * 12)
    b3 = (px + ux * LEAF_ENTRY, py + uy * LEAF_ENTRY)  # lane runs into the leaf body
    branch = f"M{pt(b0)}C{pt(b1)} {pt(b2)} {pt(b3)}"
    trunk = f"M{fmt(x1)} {fmt(TAIL_Y + dy)}V{fmt(NODE_Y + dy)}"
    node = (x1, NODE_Y + dy)
    # bbox
    xs, ys = [], []
    for x, y in leaf_outline:
        xs.append(x); ys.append(y)
    xs += [node[0] - R_NODE, node[0] + R_NODE, x1 - S / 2]
    ys += [node[1] - R_NODE, TAIL_Y + dy + S / 2]
    for x, y in bez(b0, b1, b2, b3):
        xs += [x - S / 2, x + S / 2]
    return dict(leaf=leaf, branch=branch, trunk=trunk, node=node,
                bbox=(min(xs), min(ys), max(xs), max(ys)))


_raw = mark_geometry()
_bx0, _by0, _bx1, _by1 = _raw["bbox"]
# optical centering: geometric centre of bbox -> (48, 48); leaf side is lighter,
# so nudge 1 unit right.
G = mark_geometry(48 - (_bx0 + _bx1) / 2 + 1, 48 - (_by0 + _by1) / 2)


def mark_body(ink, gold, gold_paint=None, ink_paint=None):
    """Mark drawing order: branch + leaf below, main lane + node on top."""
    gp = gold_paint or gold
    ip = ink_paint or ink
    nx, ny = G["node"]
    return (f'<g id="branch">'
            f'<path d="{G["branch"]}" fill="none" stroke="{gp}" stroke-width="{S}"/>'
            f'<path id="leaf" d="{G["leaf"]}" fill="{gp}" fill-rule="evenodd"/></g>'
            f'<g id="main">'
            f'<path d="{G["trunk"]}" fill="none" stroke="{ip}" stroke-width="{S}" stroke-linecap="round"/>'
            f'<circle id="node" cx="{fmt(nx)}" cy="{fmt(ny)}" r="{R_NODE}" fill="{ip}"/></g>')


# ---------------------------------------------------------------- wordmark
# Custom geometric lowercase drawn on the same stroke logic as the mark.
WX = 48            # x-height
WS = 10            # wordmark stroke = mark stroke S
LOCKUP_SCALE = 0.7 # wordmark scale inside the lockup
DESC = 20          # descender depth below baseline
ASC_T = 15         # t ascender above x-height
PAIRS = {"gg": 8, "gi": 11, "it": 7}


def wordmark_body(ink, dot):
    s, xh = WS, WX
    R = (xh - s) / 2
    parts = []
    x = 0.0

    def g(x0):
        cx = x0 + s / 2 + R
        cy = xh / 2
        sx = cx + R
        hr = 14  # hook radius
        bottom = xh + DESC
        d = (f'<circle cx="{fmt(cx)}" cy="{fmt(cy)}" r="{fmt(R)}" fill="none" stroke="{ink}" stroke-width="{s}"/>'
             f'<path d="M{fmt(sx)} {fmt(s / 2)}V{fmt(bottom - hr)}A{hr} {hr} 0 0 1 {fmt(sx - hr)} {fmt(bottom)}'
             f'H{fmt(cx - R * 0.55)}" fill="none" stroke="{ink}" stroke-width="{s}" stroke-linecap="round" stroke-linejoin="round"/>')
        return d, sx + s / 2

    def i(x0):
        cx = x0 + s / 2
        r = s * 0.8
        d = (f'<path d="M{fmt(cx)} {fmt(s / 2)}V{fmt(xh - s / 2)}" fill="none" stroke="{ink}" stroke-width="{s}" stroke-linecap="round"/>'
             f'<circle id="tittle" cx="{fmt(cx)}" cy="{fmt(-r - s * 0.95)}" r="{fmt(r)}" fill="{dot}"/>')
        return d, x0 + s

    def t(x0):
        cx = x0 + s / 2 + 6
        fr = 12  # foot radius
        right = cx + 18
        d = (f'<path d="M{fmt(cx)} {fmt(-ASC_T)}V{fmt(xh - s / 2 - fr)}A{fr} {fr} 0 0 0 {fmt(cx + fr)} {fmt(xh - s / 2)}'
             f'H{fmt(right)}" fill="none" stroke="{ink}" stroke-width="{s}" stroke-linecap="round" stroke-linejoin="round"/>'
             f'<path d="M{fmt(x0 + s / 2)} {fmt(s / 2)}H{fmt(right)}" fill="none" stroke="{ink}" stroke-width="{s}" stroke-linecap="round"/>')
        return d, right + s / 2

    seq = [("g", g), ("g", g), ("i", i), ("t", t)]
    prev = None
    for ch, fn in seq:
        if prev:
            x += PAIRS[prev + ch]
        d, x = fn(x)
        parts.append(d)
        prev = ch
    width = x
    top = -ASC_T - 1
    tittle_top = -(s * 0.8) * 2 - s * 0.95
    top = min(top, tittle_top)
    bottom = xh + DESC + s / 2
    return "".join(parts), (0, top, width, bottom)


# ---------------------------------------------------------------- squircle
def superellipse(cx, cy, half, n=5.0, steps=720):
    pts = []
    for k in range(steps):
        th = 2 * math.pi * k / steps
        c, s_ = math.cos(th), math.sin(th)
        x = half * math.copysign(abs(c) ** (2 / n), c)
        y = half * math.copysign(abs(s_) ** (2 / n), s_)
        pts.append(f"{x + cx:.2f} {y + cy:.2f}")
    return "M" + "L".join(pts) + "Z"


# ---------------------------------------------------------------- writers
def svg(viewbox, body, title, desc, extra_attr=""):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{viewbox}" role="img" '
            f'aria-labelledby="title desc"{extra_attr}>\n'
            f'<title id="title">{title}</title>\n<desc id="desc">{desc}</desc>\n{body}\n</svg>\n')


def write(name, content):
    (OUT / name).write_text(content)
    print("wrote", name)


MARK_DESC = ("ggit goldenbranch mark: a commit-graph main lane ending in a commit node, "
             "with a branch that forks off and ends in a golden leaf.")


def build():
    # --- mark
    for suffix, ink, gold, label in (("", INK_LIGHT, GOLD_ON_LIGHT, "for light backgrounds"),
                                     ("-dark", INK_DARK, GOLD_ON_DARK, "for dark backgrounds")):
        write(f"logo-mark{suffix}.svg",
              svg("0 0 96 96", f'<g id="symbol">{mark_body(ink, gold)}</g>',
                  f"ggit mark ({label})", MARK_DESC))
    write("logo-mark-mono.svg",
          svg("0 0 96 96", f'<g id="symbol">{mark_body("currentColor", "currentColor")}</g>',
              "ggit mark (monochrome)", MARK_DESC + " Single color, inherits currentColor.",
              ' fill="currentColor"'))

    # --- wordmark
    for suffix, ink, gold, label in (("", INK_LIGHT, GOLD_ON_LIGHT, "for light backgrounds"),
                                     ("-dark", INK_DARK, GOLD_ON_DARK, "for dark backgrounds")):
        body, (x0, y0, x1, y1) = wordmark_body(ink, gold)
        pad = 0
        vb = f"{fmt(x0 - WS / 2 - pad)} {fmt(y0 - pad)} {fmt(x1 - x0 + WS / 2 + 2 * pad)} {fmt(y1 - y0 + 2 * pad)}"
        write(f"logo-wordmark{suffix}.svg",
              svg(vb, f'<g id="wordmark">{body}</g>', f"ggit wordmark ({label})",
                  "Custom-drawn geometric lowercase wordmark 'ggit'; the dot of the i is the gold commit."))
    body, _ = wordmark_body("currentColor", "currentColor")

    # --- lockup: mark 96 tall, wordmark x-height centred on the mark's node-to-tail span
    for suffix, ink, gold, label in (("", INK_LIGHT, GOLD_ON_LIGHT, "for light backgrounds"),
                                     ("-dark", INK_DARK, GOLD_ON_DARK, "for dark backgrounds")):
        wb, (wx0, wy0, wx1, wy1) = wordmark_body(ink, gold)
        bx0, by0, bx1, by1 = G["bbox"]
        k = LOCKUP_SCALE
        gap = 20   # mark-to-wordmark gap (= 2 x stroke)
        tx = bx1 + gap + k * WS / 2
        # x-height band centred on the mark's vertical centre
        ty = (by0 + by1) / 2 - k * WX / 2
        total_w = tx + k * wx1
        body = (f'<g id="symbol">{mark_body(ink, gold)}</g>'
                f'<g id="wordmark" transform="translate({fmt(tx)} {fmt(ty)}) scale({k})">{wb}</g>')
        vb_y0 = min(by0, ty + k * wy0)
        vb_y1 = max(by1, ty + k * wy1)
        vb = f"{fmt(bx0)} {fmt(vb_y0)} {fmt(total_w - bx0)} {fmt(vb_y1 - vb_y0)}"
        write(f"logo-lockup{suffix}.svg",
              svg(vb, body, f"ggit logo lockup ({label})", MARK_DESC + " Followed by the wordmark 'ggit'."))

    # --- macOS app icon (Big Sur+ grid: 1024 canvas, 824 body at 100,100, shadow in margin)
    sq = superellipse(512, 512, 412)
    scale = 6.6
    mx = 512 - 48 * scale
    my = 512 - 48 * scale - 4
    defs = f'''<defs>
<linearGradient id="bgGrad" x1="0" y1="0" x2="0" y2="1">
<stop offset="0" stop-color="{GRAPHITE_TOP}"/><stop offset="1" stop-color="{GRAPHITE_BOTTOM}"/></linearGradient>
<linearGradient id="gold" x1="0" y1="0" x2="0" y2="1" gradientUnits="objectBoundingBox">
<stop offset="0" stop-color="#F3CF74"/><stop offset="1" stop-color="#D29E36"/></linearGradient>
<linearGradient id="goldBranch" gradientUnits="userSpaceOnUse" x1="0" y1="{fmt(G["bbox"][1])}" x2="0" y2="{fmt(G["bbox"][3])}">
<stop offset="0" stop-color="#F3CF74"/><stop offset="1" stop-color="#C9952F"/></linearGradient>
<linearGradient id="ink" gradientUnits="userSpaceOnUse" x1="0" y1="{fmt(G["bbox"][1])}" x2="0" y2="{fmt(G["bbox"][3])}">
<stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#D8D8DE"/></linearGradient>
<linearGradient id="rim" x1="0" y1="0" x2="0" y2="1">
<stop offset="0" stop-color="#FFFFFF" stop-opacity=".16"/><stop offset=".25" stop-color="#FFFFFF" stop-opacity="0"/></linearGradient>
<filter id="shadow" x="-10%" y="-10%" width="120%" height="125%" color-interpolation-filters="sRGB">
<feGaussianBlur in="SourceAlpha" stdDeviation="10"/><feOffset dy="10" result="b"/>
<feFlood flood-color="#000" flood-opacity=".3"/><feComposite in2="b" operator="in"/>
<feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter>
<filter id="markShadow" x="-20%" y="-20%" width="140%" height="140%" color-interpolation-filters="sRGB">
<feGaussianBlur in="SourceAlpha" stdDeviation="1.2"/><feOffset dy="1.2" result="b"/>
<feFlood flood-color="#000" flood-opacity=".35"/><feComposite in2="b" operator="in"/>
<feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter>
</defs>'''
    icon_mark = (f'<g id="symbol" transform="translate({fmt(mx)} {fmt(my)}) scale({scale})" filter="url(#markShadow)">'
                 f'{mark_body(INK_DARK, GOLD_ON_DARK, "url(#goldBranch)", "url(#ink)")}</g>')
    body = (defs +
            f'\n<g id="icon" filter="url(#shadow)"><path id="bg" d="{sq}" fill="url(#bgGrad)"/>'
            f'<path id="rim" d="{sq}" fill="none" stroke="url(#rim)" stroke-width="3"/></g>\n' + icon_mark)
    write("app-icon.svg", svg("0 0 1024 1024", body, "ggit app icon (macOS)",
                              "macOS Big Sur+ grid: 824px continuous-corner body centred on a 1024 canvas, "
                              "graphite background, goldenbranch mark."))

    # --- Linux / Windows variant: plain rounded square, larger body, no baked shadow
    body_l = f'''<defs>
<linearGradient id="bgGrad" x1="0" y1="0" x2="0" y2="1">
<stop offset="0" stop-color="{GRAPHITE_TOP}"/><stop offset="1" stop-color="{GRAPHITE_BOTTOM}"/></linearGradient>
<linearGradient id="goldBranch" gradientUnits="userSpaceOnUse" x1="0" y1="{fmt(G["bbox"][1])}" x2="0" y2="{fmt(G["bbox"][3])}">
<stop offset="0" stop-color="#F3CF74"/><stop offset="1" stop-color="#C9952F"/></linearGradient>
<linearGradient id="ink" gradientUnits="userSpaceOnUse" x1="0" y1="{fmt(G["bbox"][1])}" x2="0" y2="{fmt(G["bbox"][3])}">
<stop offset="0" stop-color="#FFFFFF"/><stop offset="1" stop-color="#D8D8DE"/></linearGradient>
</defs>
<rect id="bg" x="64" y="64" width="896" height="896" rx="176" fill="url(#bgGrad)"/>
<g id="symbol" transform="translate({fmt(512 - 48 * 7.2)} {fmt(512 - 48 * 7.2)}) scale(7.2)">{mark_body(INK_DARK, GOLD_ON_DARK, "url(#goldBranch)", "url(#ink)")}</g>'''
    write("app-icon-linux.svg", svg("0 0 1024 1024", body_l, "ggit app icon (Linux / Windows)",
                                    "Rounded square filling 87.5% of the canvas, no baked drop shadow; "
                                    "for Linux desktops and Windows, which do not mask icons."))

    # --- tray / menu-bar template icon: monochrome, black + alpha (macOS template image)
    write("tray-icon.svg", svg("0 0 96 96", f'<g id="symbol">{mark_body("#000000", "#000000")}</g>',
                               "ggit tray icon (template)",
                               "Monochrome mark for the macOS menu bar / system tray. Black with alpha; "
                               "macOS tints it automatically when used as a template image."))


PREVIEW = r"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ggit brand preview</title>
<style>
:root{--ink:#1D1D1F;--gold:#9A6B12;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Segoe UI",system-ui,sans-serif}
*{box-sizing:border-box}body{margin:0;background:#F5F5F7;color:var(--ink)}
header{padding:48px 56px 8px}h1{margin:0 0 4px;font-size:28px;letter-spacing:-.02em}
header p{margin:0;color:#6E6E73;max-width:760px;line-height:1.5}
section{padding:24px 56px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:#6E6E73;margin:0 0 12px}
.row{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.panel{border-radius:18px;padding:40px;display:flex;align-items:center;justify-content:center;gap:40px;flex-wrap:wrap;min-height:220px}
.light{background:#FFFFFF;box-shadow:0 0 0 1px #E5E5EA inset}.dark{background:#1C1C1E}
.gray{background:#8E8E93}.goldbg{background:#E0B24A}
.busy{background:repeating-linear-gradient(45deg,#c9b38a 0 14px,#6f7d6a 14px 28px,#e9e2d0 28px 42px,#3b4a5a 42px 56px)}
.panel img{display:block}
.label{font-size:12px;color:#8E8E93;text-align:center;margin-top:8px}
.dark .label{color:#8E8E93}
.sizes{display:flex;align-items:flex-end;gap:28px}
.icons{display:flex;align-items:flex-end;gap:32px;flex-wrap:wrap}
.mask{overflow:hidden;background:#1C1C1E;display:flex;align-items:center;justify-content:center}
.swatches{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px}
.sw{border-radius:14px;overflow:hidden;background:#fff;box-shadow:0 0 0 1px #E5E5EA inset;font-size:12px}
.sw div{height:64px}.sw p{margin:8px 10px;line-height:1.4}.sw b{display:block;font-size:13px}
.ui{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
.btn{border:0;border-radius:8px;padding:8px 16px;font:600 13px/1 inherit;font-family:inherit}
.light .btn.fill{background:#9A6B12;color:#fff}.light .btn.fill:hover{background:#87600F}.light .btn.fill:active{background:#74520D}
.dark .btn.fill{background:#E0B24A;color:#1C1C1E}.dark .btn.fill:hover{background:#EBC266}.dark .btn.fill:active{background:#C99B38}
.light .link{color:#9A6B12}.dark .link{color:#E0B24A}
.light .chip{background:#FBF3E0;color:#74520D}.dark .chip{background:rgba(224,178,74,.16);color:#EBC266}
.chip{border-radius:999px;padding:4px 10px;font-size:12px;font-weight:600}
.mono{display:flex;gap:40px;align-items:center}
.panel svg{width:96px;height:96px;display:block}
</style></head><body>
<header><h1>ggit &mdash; goldenbranch</h1>
<p>Brand preview. Every asset below is generated by <code>tools/build.py</code> and <code>tools/export.mjs</code>. Open this file directly in a browser.</p></header>

<section><h2>Primary lockup</h2><div class="row">
<div class="panel light"><img src="logo-lockup.svg" width="360" alt="ggit lockup"></div>
<div class="panel dark"><img src="logo-lockup-dark.svg" width="360" alt="ggit lockup (dark)"></div></div></section>

<section><h2>Mark &amp; wordmark</h2><div class="row">
<div class="panel light"><img src="logo-mark.svg" width="140" alt="mark"><img src="logo-wordmark.svg" width="200" alt="wordmark"></div>
<div class="panel dark"><img src="logo-mark-dark.svg" width="140" alt="mark dark"><img src="logo-wordmark-dark.svg" width="200" alt="wordmark dark"></div></div></section>

<section><h2>Size test &middot; 16 / 24 / 32 / 64 / 128 px</h2><div class="row">
<div class="panel light"><div class="sizes">
<img src="logo-mark.svg" width="16"><img src="logo-mark.svg" width="24"><img src="logo-mark.svg" width="32"><img src="logo-mark.svg" width="64"><img src="logo-mark.svg" width="128"></div></div>
<div class="panel dark"><div class="sizes">
<img src="logo-mark-dark.svg" width="16"><img src="logo-mark-dark.svg" width="24"><img src="logo-mark-dark.svg" width="32"><img src="logo-mark-dark.svg" width="64"><img src="logo-mark-dark.svg" width="128"></div></div></div></section>

<section><h2>Monochrome (currentColor) &middot; tray template</h2><div class="row">
<div class="panel light"><div class="mono" style="color:#000">%%MONO%%<span style="color:#1D1D1F">%%MONO%%</span><img src="tray-iconTemplate@2x.png" width="18" alt="tray"></div></div>
<div class="panel dark"><div class="mono" style="color:#fff">%%MONO%%<span style="color:#E0B24A">%%MONO%%</span></div></div></div></section>

<section><h2>Backgrounds: mid-grey, brand gold, busy</h2><div class="row" style="grid-template-columns:1fr 1fr 1fr">
<div class="panel gray"><img src="logo-mark-dark.svg" width="96"><img src="app-icon.svg" width="96"></div>
<div class="panel goldbg"><span style="color:#1D1D1F">%%MONO%%</span><img src="app-icon.svg" width="96"></div>
<div class="panel busy"><img src="app-icon.svg" width="120"><img src="app-icon-linux.svg" width="96"></div></div></section>

<section><h2>App icon &middot; macOS (Big Sur grid, transparent margin) and Linux/Windows</h2><div class="row">
<div class="panel light"><div class="icons">
<div><img src="app-icon-1024.png" width="256"><div class="label">macOS 256</div></div>
<div><img src="app-icon.svg" width="128"><div class="label">128</div></div>
<div><img src="app-icon.svg" width="64"><div class="label">64</div></div>
<div><img src="app-icon.svg" width="32"><div class="label">32</div></div>
<div><img src="app-icon.svg" width="16"><div class="label">16</div></div></div></div>
<div class="panel dark"><div class="icons">
<div><img src="app-icon-linux-1024.png" width="256"><div class="label">Linux / Windows 256</div></div>
<div><img src="app-icon-linux.svg" width="128"><div class="label">128</div></div>
<div><img src="app-icon-linux.svg" width="48"><div class="label">48</div></div>
<div><img src="app-icon-linux.svg" width="32"><div class="label">32</div></div>
<div><img src="app-icon-linux.svg" width="16"><div class="label">16</div></div></div></div></div></section>

<section><h2>Mask test: circle and squircle crops of the symbol</h2><div class="row">
<div class="panel light"><div class="mask" style="width:140px;height:140px;border-radius:50%"><img src="logo-mark-dark.svg" width="92"></div>
<div class="mask" style="width:140px;height:140px;border-radius:32px"><img src="logo-mark-dark.svg" width="100"></div></div>
<div class="panel dark"><div class="mask" style="width:140px;height:140px;border-radius:50%;background:#2C2C2E"><img src="logo-mark-dark.svg" width="92"></div>
<div class="mask" style="width:140px;height:140px;border-radius:32px;background:#F5F5F7"><img src="logo-mark.svg" width="100"></div></div></div></section>

<section><h2>Accent in UI</h2><div class="row">
<div class="panel light"><div class="ui"><button class="btn fill">Commit</button><span class="link">main &rarr; feature/login</span><span class="chip">HEAD</span></div></div>
<div class="panel dark"><div class="ui"><button class="btn fill">Commit</button><span class="link">main &rarr; feature/login</span><span class="chip">HEAD</span></div></div></div></section>

<section><h2>Color tokens</h2><div class="swatches">
<div class="sw"><div style="background:#E0B24A"></div><p><b>gold-400 #E0B24A</b>Brand gold &middot; dark accent<br>8.62:1 on #1C1C1E</p></div>
<div class="sw"><div style="background:#EBC266"></div><p><b>gold-300 #EBC266</b>Dark hover<br>10.08:1 on #1C1C1E</p></div>
<div class="sw"><div style="background:#C99B38"></div><p><b>gold-500 #C99B38</b>Dark pressed<br>6.67:1 on #1C1C1E</p></div>
<div class="sw"><div style="background:#B3822A"></div><p><b>gold-600 #B3822A</b>Mark on light<br>3.42:1 on #FFFFFF</p></div>
<div class="sw"><div style="background:#9A6B12"></div><p><b>gold-700 #9A6B12</b>Light accent<br>4.68:1 on #FFFFFF</p></div>
<div class="sw"><div style="background:#87600F"></div><p><b>gold-750 #87600F</b>Light hover<br>5.66:1 on #FFFFFF</p></div>
<div class="sw"><div style="background:#74520D"></div><p><b>gold-800 #74520D</b>Light pressed<br>7.11:1 on #FFFFFF</p></div>
<div class="sw"><div style="background:#FBF3E0"></div><p><b>gold-50 #FBF3E0</b>Light tint (selection)</p></div>
<div class="sw"><div style="background:#1D1D1F"></div><p><b>ink #1D1D1F</b>Mark/wordmark on light</p></div>
<div class="sw"><div style="background:#F5F5F7"></div><p><b>paper #F5F5F7</b>Mark/wordmark on dark</p></div>
<div class="sw"><div style="background:#1C1C1E"></div><p><b>graphite #1C1C1E</b>Dark surface / icon base</p></div>
<div class="sw"><div style="background:#2C2C2E"></div><p><b>graphite-2 #2C2C2E</b>Icon top / raised dark</p></div>
</div></section>
<footer style="padding:24px 56px 56px;color:#8E8E93;font-size:12px">ggit &middot; GPL-3.0 &middot; brand assets in assets/brand/</footer>
</body></html>
"""


def build_preview():
    mono_svg = (OUT / "logo-mark-mono.svg").read_text().strip()
    # unique ids per inline copy are not needed (title/desc only); drop aria ids to avoid duplicates
    mono_svg = mono_svg.replace(' role="img" aria-labelledby="title desc"', ' aria-hidden="true"')
    mono_svg = mono_svg.replace('<title id="title">', '<title>').replace('<desc id="desc">', '<desc>')
    write("preview.html", PREVIEW.replace("%%MONO%%", mono_svg))


if __name__ == "__main__":
    build()
    build_preview()
