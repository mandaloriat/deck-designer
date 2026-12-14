#!/usr/bin/env node
/**
 * cider-import: converts a Cider game folder into one deck-designer project.
 *
 *   cider-import <cider-game-dir> <out-dir> [--name "Title"] [--config cider-import.json]
 *
 * <cider-game-dir> holds decks/<deck>/{cards.csv,attributes.csv,*.html,*.css} and assets/.
 * Every Cider deck becomes one component type. Each Cider template becomes a Liquid
 * partial under templates/<deck>/, and the type's template dispatches on the row's
 * front_template / back_template value, which is what Cider did per card.
 *
 * Cider templates are laid out in pixels. They are kept as they are and zoomed onto
 * the physical card, so the converted card looks like the Cider one without rewriting
 * every length. The physical size comes from the template's root element at an
 * assumed resolution (300 dpi below 1200 px wide, 600 above), overridable per deck:
 *
 *   { "decks": { "board": { "dpi": 300 }, "ten-days": { "skip": true } } }
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import postcss from 'postcss';
import YAML from 'yaml';

const require = createRequire(import.meta.url);

// ------------------------------------------------------------------ helpers

const kebab = (s) => String(s ?? '').trim().replace(/ /g, '-').toLowerCase(); // Cider's StringUtils.toKebabCase
const snake = (s) => kebab(s).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const slug = (s) =>
  String(s ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
const round = (n, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
const readCsv = (file) =>
  parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''), { columns: true, skip_empty_lines: true, relax_quotes: true, relax_column_count: true });

class Report {
  constructor() {
    this.lines = [];
  }
  warn(scope, message) {
    this.lines.push(`- **${scope}**: ${message}`);
    console.warn(`warning [${scope}] ${message}`);
  }
}

// ------------------------------------------------------------------ fonts

const GOOGLE_FONT = /https?:\/\/fonts\.googleapis\.com\/css2?\?[^"')\s]+/g;

function googleFamilies(text) {
  const out = new Set();
  for (const url of text.match(GOOGLE_FONT) ?? []) {
    for (const m of url.replace(/&amp;/g, '&').matchAll(/family=([^&:]+)/g)) out.add(decodeURIComponent(m[1].replace(/\+/g, ' ')));
  }
  return out;
}

/** Vendors a family from its @fontsource package: every latin weight, normal and italic. */
function vendorFont(family, outDir, report, alias) {
  const pkg = `@fontsource/${slug(family)}`;
  let dir;
  try {
    dir = path.join(path.dirname(require.resolve(`${pkg}/package.json`)), 'files');
  } catch {
    report.warn('fonts', `"${family}" not vendored: install ${pkg} next to cider-import and re-run.`);
    return [];
  }
  const entries = [];
  for (const file of fs.readdirSync(dir).sort()) {
    const m = /^(.*)-latin-(\d{3})-(normal|italic)\.woff2$/.exec(file);
    if (!m) continue;
    fs.mkdirSync(path.join(outDir, 'fonts'), { recursive: true });
    fs.copyFileSync(path.join(dir, file), path.join(outDir, 'fonts', file));
    entries.push({ family: alias ?? family, src: `fonts/${file}`, weight: m[2], style: m[3] });
  }
  return entries;
}

// ------------------------------------------------------------------ handlebars -> liquid

const HB = /\{\{(\{?)\s*([^{}]+?)\s*\}?\}\}/g;

/**
 * Translates the Handlebars Cider templates actually use into Liquid. Anything else
 * is reported and left as a Liquid comment, so the build fails loudly rather than
 * rendering something quietly different.
 */
function translate(src, ctx, mode) {
  return src.replace(HB, (match, triple, inner) => {
    const tokens = inner.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    const [head, ...rest] = tokens;
    const fieldOf = (ref) => {
      if (!ref?.startsWith('card.')) return null;
      const key = ref.slice(5);
      if (key === 'name' || key === 'id') return key;
      const field = ctx.fieldByKebab.get(key.toLowerCase());
      if (!field) ctx.report.warn(ctx.scope, `template refers to unknown field ${ref}`);
      return field ?? snake(key);
    };

    if (head === '#if' || head === '#unless') {
      const f = fieldOf(rest[0]);
      if (!f) return unsupported(match, ctx);
      const boolean = ctx.booleanFields.has(f);
      const truthy = boolean ? `card.raw.${f} == 'true'` : `card.raw.${f} != blank`;
      const falsy = boolean ? `card.raw.${f} != 'true'` : `card.raw.${f} == blank`;
      return `{% if ${head === '#if' ? truthy : falsy} %}`;
    }
    if (head === 'else') return '{% else %}';
    if (head === '/if' || head === '/unless') return '{% endif %}';

    if ((head === 'compile' || head === 'compileImages') && rest[0]) {
      const f = fieldOf(rest[0]);
      ctx.richFields.add(f);
      return `{{ card.${f} }}`;
    }
    if (head === 'index' && rest[0] === 'assets' && rest[1]) {
      const f = fieldOf(rest[1]);
      ctx.assetFields.add(f);
      return `{{ card.${f}_asset }}`;
    }
    if (head?.startsWith('assets.') && rest.length === 0) {
      const file = ctx.assets.get(kebab(head.slice(7)));
      if (!file) {
        ctx.report.warn(ctx.scope, `asset "${head.slice(7)}" does not exist; Cider rendered it empty`);
        return '';
      }
      return mode === 'static-css' ? `../../${file}` : `{{ '${file}' | asset }}`;
    }
    if (head?.startsWith('card.') && rest.length === 0) {
      const f = fieldOf(head);
      return triple ? `{{ card.raw.${f} }}` : `{{ card.${f} }}`;
    }
    return unsupported(match, ctx);
  });
}

function unsupported(match, ctx) {
  ctx.report.warn(ctx.scope, `unsupported Handlebars construct left as a comment: ${match}`);
  ctx.unsupported++;
  return `{% comment %}cider: ${match.replace(/[{}%]/g, '')}{% endcomment %}`;
}

// ------------------------------------------------------------------ css

/** Inlines local @import / <link rel=stylesheet> targets and strips Google Fonts imports. */
function resolveImports(css, baseDir, seen = new Set()) {
  return css.replace(/@import\s+(?:url\()?\s*['"]?([^'")\s;]+)['"]?\s*\)?[^;]*;/g, (m, href) => {
    if (/^https?:/.test(href)) return '';
    const file = path.resolve(baseDir, href);
    if (seen.has(file) || !fs.existsSync(file)) return '';
    seen.add(file);
    return resolveImports(fs.readFileSync(file, 'utf8'), path.dirname(file), seen);
  });
}

/** Prefixes every selector with the template's scope, as Cider did with its preview uuid. */
function scopeCss(css, scope) {
  const placeholders = [];
  const masked = css.replace(HB, (m) => `__hb${placeholders.push(m) - 1}__`);
  const root = postcss.parse(masked);
  root.walkRules((rule) => {
    if (rule.parent?.type === 'atrule' && /keyframes$/i.test(rule.parent.name)) return;
    rule.selectors = rule.selectors.map((sel) => {
      const s = sel.trim();
      if (/^(html|body|:root)\b/.test(s)) return s.replace(/^(html|body|:root)/, scope);
      return `${scope} ${s}`;
    });
  });
  return root.toString().replace(/__hb(\d+)__/g, (_, i) => placeholders[Number(i)]);
}

/** Reads the root element's px size from its rule, resolving var() within the same rule. */
function rootSize(html, css) {
  const tag = /<([a-z][a-z0-9-]*)\b([^>]*)>/i.exec(html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(link|meta|style)\b[^>]*>/gi, ''));
  const classes = /class\s*=\s*"([^"]*)"/.exec(tag?.[2] ?? '')?.[1]?.split(/\s+/).filter(Boolean) ?? [];
  const masked = css.replace(HB, '0');
  let size = null;
  postcss.parse(masked).walkRules((rule) => {
    if (size) return;
    if (!rule.selectors.some((s) => classes.some((c) => s.trim() === `.${c}`))) return;
    const decls = {};
    rule.walkDecls((d) => (decls[d.prop] = d.value));
    const px = (v) => {
      if (!v) return null;
      const varRef = /^var\((--[\w-]+)\)$/.exec(v.trim());
      if (varRef) return px(decls[varRef[1]]);
      const m = /^([\d.]+)px$/.exec(v.trim());
      return m ? Number(m[1]) : null;
    };
    const w = px(decls.width);
    const h = px(decls.height);
    if (w && h) size = { width: w, height: h };
  });
  return size;
}

// ------------------------------------------------------------------ main

function main() {
  const args = process.argv.slice(2);
  const positional = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
  const opt = (name) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const [src, out] = positional;
  if (!src || !out) {
    console.error('usage: cider-import <cider-game-dir> <out-dir> [--name "Title"] [--config file.json]');
    process.exit(3);
  }
  const config = opt('config') ? JSON.parse(fs.readFileSync(opt('config'), 'utf8')) : {};
  const report = new Report();
  const name = opt('name') ?? config.name ?? path.basename(path.resolve(src));

  if (fs.existsSync(out) && fs.readdirSync(out).length) {
    console.error(`${out} is not empty; refusing to overwrite.`);
    process.exit(1);
  }
  fs.mkdirSync(out, { recursive: true });

  // Assets: copied as they are, addressable by Cider's kebab-case name.
  const assets = new Map();
  const assetSrc = path.join(src, 'assets');
  if (fs.existsSync(assetSrc)) {
    fs.cpSync(assetSrc, path.join(out, 'assets'), { recursive: true });
    for (const file of fs.readdirSync(assetSrc).sort()) {
      assets.set(kebab(file.replace(/\.[^.]+$/, '')), `assets/${file}`);
    }
  }

  const families = new Set();
  const seenIds = new Set();
  const cardTypes = [];
  const usesArial = { value: false };
  fs.mkdirSync(path.join(out, 'templates'), { recursive: true });
  fs.mkdirSync(path.join(out, 'data'), { recursive: true });

  fs.writeFileSync(
    path.join(out, 'templates', 'cider.css'),
    `/* Converted Cider templates are drawn at their original pixel size and zoomed onto the card. */
.cider-stage { position: absolute; left: 0; top: 0; }
/* Cider inserted icons as bare <img>; keep their natural size unless a template rule says otherwise. */
.cider-stage .dd-icon { height: auto; width: auto; vertical-align: baseline; }
`,
  );

  const decksDir = path.join(src, 'decks');
  for (const deck of fs.readdirSync(decksDir).sort()) {
    const deckDir = path.join(decksDir, deck);
    if (!fs.statSync(deckDir).isDirectory()) continue;
    const deckConfig = config.decks?.[deck] ?? {};
    if (deckConfig.skip) continue;
    if (!fs.existsSync(path.join(deckDir, 'cards.csv'))) {
      report.warn(deck, 'no cards.csv, skipped (template sketches only). Its files are kept in the archive.');
      continue;
    }
    const scope = deck;
    const rows = readCsv(path.join(deckDir, 'cards.csv'));
    const attributes = fs.existsSync(path.join(deckDir, 'attributes.csv')) ? readCsv(path.join(deckDir, 'attributes.csv')) : [];
    if (rows.length === 0) {
      report.warn(deck, 'cards.csv has no rows, skipped.');
      continue;
    }

    // Fields, keyed by Cider's kebab-case attribute name.
    const fieldByKebab = new Map();
    const attrInfo = new Map();
    for (const a of attributes) {
      const key = kebab(a.Name);
      if (!key || key === 'name') continue;
      const field = snake(a.Name);
      fieldByKebab.set(key, field);
      attrInfo.set(field, { type: a.Type, options: (a.Options ?? '').split('|').map((s) => s.trim()).filter(Boolean), column: a.Name });
    }
    const booleanFields = new Set(
      [...attrInfo].filter(([, i]) => i.type === 'option' && i.options.length === 2 && i.options.every((o) => o === 'true' || o === 'false')).map(([f]) => f),
    );
    const ctx = { scope, report, fieldByKebab, booleanFields, richFields: new Set(), assetFields: new Set(), assets, unsupported: 0 };

    // Templates referenced by rows.
    const used = { front: new Map(), back: new Map() };
    for (const row of rows) {
      for (const face of ['front', 'back']) {
        const t = kebab(row[face === 'front' ? 'Front Template' : 'Back Template']);
        if (t) used[face].set(t, (used[face].get(t) ?? 0) + 1);
      }
    }
    const templateNames = [...new Set([...used.front.keys(), ...used.back.keys()])];
    const mainFront = [...used.front].sort((a, b) => b[1] - a[1])[0]?.[0];

    const partials = new Map();
    const styles = ['templates/cider.css'];
    fs.mkdirSync(path.join(out, 'templates', deck), { recursive: true });

    for (const t of templateNames) {
      const htmlFile = path.join(deckDir, `${t}.html`);
      const cssFile = path.join(deckDir, `${t}.css`);
      if (!fs.existsSync(htmlFile)) {
        report.warn(deck, `template "${t}" is referenced by cards but ${t}.html is missing`);
        continue;
      }
      let html = fs.readFileSync(htmlFile, 'utf8');
      let css = fs.existsSync(cssFile) ? fs.readFileSync(cssFile, 'utf8') : '';
      googleFamilies(html + css).forEach((f) => families.add(f));

      // Local stylesheets linked from the HTML are inlined into the CSS.
      html = html.replace(/<link\b[^>]*>/gi, (tag) => {
        const href = /href\s*=\s*"([^"]+)"/.exec(tag)?.[1];
        if (href && /rel\s*=\s*"stylesheet"/.test(tag) && !/^https?:/.test(href)) css = `@import url('${href}');\n${css}`;
        return '';
      });
      css = resolveImports(css, deckDir);
      // `//` is not a CSS comment: browsers drop it as an invalid declaration up to the
      // next `;`, which in these files is the end of the line. Same effect, parseable.
      css = css.replace(/(^|[\s;{}])\/\/([^\n]*)/g, (m, lead, rest) => `${lead}/* ${rest.replace(/\*\//g, '* /')} */`);
      if (/font-family:[^;]*\b(Arial|Helvetica)\b/i.test(css)) usesArial.value = true;

      const size = deckConfig.templates?.[t] ?? rootSize(html, css);
      partials.set(t, { html: html.trim(), css, size });
    }

    // Geometry: the main front template, at the assumed or configured dpi.
    const base = partials.get(mainFront)?.size ?? deckConfig.size;
    if (!base) {
      report.warn(deck, `cannot work out the card size of "${mainFront}"; set decks.${deck}.size {width,height} in px. Skipped.`);
      continue;
    }
    const dpi = deckConfig.dpi ?? (base.width >= 1200 ? 600 : 300);
    const widthMm = round((base.width / dpi) * 25.4, 2);
    const heightMm = round((base.height / dpi) * 25.4, 2);
    const cssPxWidth = (widthMm / 25.4) * 96;

    for (const [t, p] of partials) {
      const size = p.size ?? base;
      if (!p.size) report.warn(deck, `template "${t}": root size not found, assuming the deck size ${base.width}x${base.height}px`);
      if (Math.abs(size.width / size.height - base.width / base.height) > 0.01) {
        report.warn(deck, `template "${t}" is ${size.width}x${size.height}px, a different shape from the card (${base.width}x${base.height}px); it is scaled to the card width.`);
      }
      const zoom = round(cssPxWidth / size.width, 6);
      const cls = `cider-${deck}-${t}`.replace(/[^a-zA-Z0-9_-]/g, '-');
      const dynamic = HB.test(p.css);
      HB.lastIndex = 0;
      const body = translate(p.html, ctx, 'html');
      let partial = `{%- comment -%} Converted from Cider: decks/${deck}/${t}.html. Pixel layout, zoomed onto the card. {%- endcomment -%}
<div class="cider-stage ${cls}" data-card="{{ card.id }}" style="zoom: ${zoom}">
${body}
</div>
`;
      if (dynamic) {
        partial += `<style>\n${translate(scopeCss(p.css, `.${cls}[data-card="{{ card.id }}"]`), ctx, 'inline-css')}\n</style>\n`;
      } else if (p.css.trim()) {
        const cssOut = `templates/${deck}/${t}.css`;
        fs.writeFileSync(path.join(out, cssOut), `/* Converted from Cider: decks/${deck}/${t}.css */\n${translate(scopeCss(p.css, `.${cls}`), ctx, 'static-css')}\n`);
        styles.push(cssOut);
      }
      fs.writeFileSync(path.join(out, 'templates', deck, `${t}.liquid`), partial);
    }

    // The type's own templates dispatch on the row's Cider template name.
    const dispatcher = (face) => {
      const names = [...used[face].keys()].filter((t) => partials.has(t));
      if (names.length === 0) return null;
      const file = `templates/${deck}/_${face}.liquid`;
      const body =
        names.length === 1
          ? `{% render '${deck}/${names[0]}', card: card %}\n`
          : `{%- case card.raw.${face}_template -%}\n${names
              .map((t) => `  {%- when '${t}' -%}{% render '${deck}/${t}', card: card %}`)
              .join('\n')}\n{%- endcase -%}\n`;
      fs.writeFileSync(path.join(out, file), body);
      return file;
    };
    const frontFile = dispatcher('front');
    const backFile = dispatcher('back');

    // Data. Cider field values go in as written, except that icon tokens in fields
    // rendered through {{compile}} become [[icon]] rich-text tokens.
    const missing = {};
    const fieldNames = [...attrInfo.keys()];
    const outRows = rows.map((row, i) => {
      // Ids are project-wide: a name already used by another deck gets the deck as prefix.
      let id = slug(row.Name) || `${deck}-${i + 1}`;
      if (seenIds.has(id)) id = `${deck}-${id}`;
      while (seenIds.has(id)) id = `${id}-${i + 1}`;
      seenIds.add(id);
      const record = {
        id,
        name: row.Name ?? '',
        copies: Number.parseInt(row.Count ?? '1', 10) || 1,
        front_template: kebab(row['Front Template']),
        back_template: kebab(row['Back Template']),
      };
      for (const f of fieldNames) {
        let value = row[attrInfo.get(f).column] ?? '';
        if (ctx.richFields.has(f)) {
          value = value.replace(/\{\{\s*([^}\s]+)(?:\s+(\d+))?\s*\}\}/g, (m, token, count) => {
            if (!assets.has(kebab(token))) {
              report.warn(deck, `${row.Name}: icon {{${token}}} has no asset; Cider rendered nothing, dropped.`);
              return '';
            }
            return `[[${kebab(token)}]]`.repeat(Number(count) || 1);
          });
          if (/[*_]/.test(value)) report.warn(deck, `${row.Name}.${f} contains * or _, which rich text reads as emphasis.`);
        }
        record[f] = value;
      }
      for (const f of ctx.assetFields) {
        const value = f === 'name' ? record.name : record[f] ?? '';
        const file = assets.get(kebab(value));
        if (value && !file) (missing[f] ??= []).push(value);
        record[`${f}_asset`] = file ?? '';
      }
      return record;
    });

    for (const [f, values] of Object.entries(missing)) {
      report.warn(deck, `${values.length} value(s) of ${f} name no asset, so Cider drew no image for them: ${values.join(', ')}`);
    }
    const dataFile = `data/${deck}.csv`;
    fs.writeFileSync(path.join(out, dataFile), stringify(outRows, { header: true }));

    const fields = {
      name: { type: 'text', required: true },
      front_template: { type: 'enum', values: [...used.front.keys()] },
      back_template: { type: 'enum', values: [...used.back.keys()].length ? [...used.back.keys()] : [''] },
    };
    if (!backFile) delete fields.back_template;
    for (const f of fieldNames) {
      const info = attrInfo.get(f);
      const values = new Set(outRows.map((r) => r[f]).filter((v) => v !== ''));
      if (ctx.richFields.has(f)) fields[f] = { type: 'richtext' };
      else if (info.type === 'option' && info.options.length && [...values].every((v) => info.options.includes(v))) {
        fields[f] = { type: 'enum', values: info.options };
      } else fields[f] = { type: 'text' };
    }
    for (const f of ctx.assetFields) fields[`${f}_asset`] = { type: 'image' };
    if (booleanFields.size) {
      report.warn(
        deck,
        `fields ${[...booleanFields].join(', ')} are true/false options. Cider treated the text "false" as true in {{#if}}, so it drew those edges anyway; the conversion tests for "true", which is what the data says.`,
      );
    }

    cardTypes.push({
      id: deck,
      name: deck,
      template: frontFile,
      ...(backFile ? { back: backFile } : {}),
      styles,
      data: dataFile,
      card: { width: widthMm, height: heightMm, bleed: 0, safe: 0, cornerRadius: 0 },
      fields,
    });
    console.error(`${deck}: ${outRows.length} rows, ${partials.size} template(s), ${widthMm}x${heightMm} mm (${base.width}x${base.height}px at ${dpi} dpi)`);
  }

  // Fonts.
  const fonts = [];
  for (const family of [...families].sort()) fonts.push(...vendorFont(family, out, report));
  if (usesArial.value) {
    fonts.push(...vendorFont('Arimo', out, report, 'Arial'));
    report.warn('fonts', 'Arial is mapped to Arimo (metric-compatible, vendored) so renders do not depend on the machine.');
  }

  const deckYaml = {
    version: 1,
    name,
    description: `Converted from Cider (${path.basename(path.resolve(src))}).`,
    units: 'mm',
    // Deck-wide default; every converted type sets its own size below.
    card: { width: 63, height: 88, bleed: 0, safe: 0, cornerRadius: 0 },
    render: { dpi: 300, background: 'transparent' },
    fonts,
    icons: { dir: 'assets', extensions: ['svg', 'png', 'webp', 'jpg'] },
    output: { dir: 'dist' },
    cardTypes,
  };
  fs.writeFileSync(path.join(out, 'deck.yaml'), YAML.stringify(deckYaml, { lineWidth: 120 }));
  fs.writeFileSync(path.join(out, '.gitignore'), 'dist/\n');

  const readme = `# ${name}

Converted from Cider with \`cider-import\` on ${new Date().toISOString().slice(0, 10)}.

Each Cider deck is a component type; each Cider template is a Liquid partial in
\`templates/<deck>/\`, still laid out in Cider's pixels and zoomed onto the card
(\`zoom\` on \`.cider-stage\`). The type's \`_front.liquid\` / \`_back.liquid\` picks the
partial from the row's \`front_template\` / \`back_template\`, as Cider did.

Templates that use card values in their CSS keep that CSS inline in the partial,
scoped to the card; the others have it in \`templates/<deck>/<template>.css\`.

New work can stay in this pixel layout or move to millimetres one template at a
time: deck-designer does not mind which.

## Notes from the conversion

${report.lines.length ? report.lines.join('\n') : 'None.'}
`;
  fs.writeFileSync(path.join(out, 'README.md'), readme);
  if (fs.existsSync(path.join(src, 'README.md'))) fs.copyFileSync(path.join(src, 'README.md'), path.join(out, 'GAME.md'));
  console.error(`Wrote ${out} with ${cardTypes.length} component type(s), ${report.lines.length} note(s).`);
}

main();
