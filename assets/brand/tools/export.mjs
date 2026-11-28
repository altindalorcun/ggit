// Export PNGs from the brand SVG masters.
// Usage (from this folder):  npm install && npm run export
// Requires @resvg/resvg-js (devDependency, installed locally; nothing global).
import { Resvg } from '@resvg/resvg-js';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function render(src, out, width, { background, height } = {}) {
  const svg = readFileSync(join(root, src), 'utf8');
  const opts = { fitTo: { mode: 'width', value: width }, font: { loadSystemFonts: false } };
  if (background) opts.background = background;
  let png = new Resvg(svg, opts).render().asPng();
  writeFileSync(join(root, out), png);
  console.log('wrote', out);
}

// Key artifact: macOS app icon, transparent margins per the Big Sur grid.
render('app-icon.svg', 'app-icon-1024.png', 1024);
// Linux / Windows icon source (no squircle mask, no baked shadow).
render('app-icon-linux.svg', 'app-icon-linux-1024.png', 1024);
render('app-icon-linux.svg', 'app-icon-linux-512.png', 512);
// macOS menu bar template image (Template suffix => auto-tinted by macOS).
render('tray-icon.svg', 'tray-iconTemplate.png', 18);
render('tray-icon.svg', 'tray-iconTemplate@2x.png', 36);
// Handy raster previews for README / docs.
render('logo-mark.svg', 'logo-mark-512.png', 512);
render('logo-mark-dark.svg', 'logo-mark-dark-512.png', 512);
render('logo-lockup.svg', 'logo-lockup-1200.png', 1200);
render('logo-lockup-dark.svg', 'logo-lockup-dark-1200.png', 1200);
