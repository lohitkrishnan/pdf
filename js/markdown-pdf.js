// Markdown → PDF, entirely in the browser. marked parses the text; this file lays it out and
// draws it with pdf-lib as real, selectable text.
//
// Fonts: Helvetica and Courier (built into every PDF reader) cover Western text. Other
// characters in the bundled Noto Sans (₹, →, Greek, Cyrillic) use that. Everything else, such as
// Malayalam, Hindi, Chinese or emoji, is painted with the device's own fonts and placed as a
// picture: pdf-lib's font shaper can't handle those scripts, and a picture beats "?".
//
// Nothing is ever fetched from the document's links: pictures on the web show as a link instead.

import { marked } from '../vendor/marked.esm.js';
import { loadUnicodeFont } from './pdf-utils.js';

export const PAGE_SIZES = { a4: [595.28, 841.89], letter: [612, 792] };

const MARGIN_X = 56;
const MARGIN_TOP = 56;
const MARGIN_BOTTOM = 60;
const BODY = 10.5;
const LEADING = 1.5;
const HEADING_SIZES = [22, 17, 14, 12, 11, 10.5];

const INK = '#24221f';
const GREY = '#6f6a62';
const LINK = '#1a5fb4';
const RULE = '#d9d3c7';
const CODE_BG = '#f4f1ea';

const CJK = /[\u2e80-\u303f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;

const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;
const graphemes = (s) => (segmenter ? [...segmenter.segment(s)].map((g) => g.segment) : [...s]);

const parseHtml = (html) => new DOMParser().parseFromString(html, 'text/html'); // inert: runs and loads nothing
const decodeEntities = (s) => (s.includes('&') ? parseHtml(s.replace(/</g, '&lt;')).documentElement.textContent : s);

/** Drop invisible characters that no font can draw, and combine accents with their letters. */
const cleanText = (s) => s.normalize('NFC').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b\u2060\ufeff]/g, '');

const slugify = (s) => s.toLowerCase().trim().replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '').replace(/\s/g, '-');

function hexToRgb(hex) {
    const n = Number.parseInt(hex.slice(1), 16);
    return window.PDFLib.rgb((n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

/** Split YAML front matter (--- … ---) off the top of a file, keeping only its title. */
function splitFrontMatter(source) {
    const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(source);
    if (!m || !/^[\w-]+[ \t]*:/m.test(m[1])) return { body: source, title: '' };
    const t = /^title[ \t]*:[ \t]*(.+)$/im.exec(m[1]);
    return { body: source.slice(m[0].length), title: t ? t[1].trim().replace(/^(["'])(.*)\1$/, '$2') : '' };
}

/* ---------- Inline content: Markdown tokens → atoms ---------- */

const HTML_STYLES = {
    b: { bold: true }, strong: { bold: true }, th: { bold: true }, summary: { bold: true },
    h1: { bold: true }, h2: { bold: true }, h3: { bold: true }, h4: { bold: true }, h5: { bold: true }, h6: { bold: true },
    i: { italic: true }, em: { italic: true },
    code: { mono: true }, kbd: { mono: true }, samp: { mono: true }, pre: { mono: true },
    s: { strike: true }, del: { strike: true }, strike: { strike: true },
};
const HTML_BLOCKS = /^(p|div|h[1-6]|li|ul|ol|tr|table|section|article|details|summary|blockquote|pre|center|dt|dd|hr)$/;

/**
 * Flatten inline tokens into atoms: { t: 'text', text, style }, { t: 'space', style }, { t: 'br' }
 * and { t: 'image', img, style }. Text atoms with nothing between them stay together on a line.
 */
function inlineAtoms(tokens, images, baseStyle = {}) {
    const atoms = [];

    const text = (raw, style) => {
        for (const part of cleanText(raw).split(/([ \t\r\n]+)/)) {
            if (!part) continue;
            if (/^[ \t\r\n]/.test(part)) {
                atoms.push({ t: 'space', style });
            } else if (CJK.test(part)) {
                // These scripts have no spaces, so a line may break after any character.
                for (const g of graphemes(part)) {
                    if (CJK.test(g)) atoms.push({ t: 'text', text: g, style }, { t: 'break' });
                    else atoms.push({ t: 'text', text: g, style });
                }
            } else {
                atoms.push({ t: 'text', text: part, style });
            }
        }
    };

    const image = (href, alt, style) => {
        const img = images.get(href);
        if (img) {
            atoms.push({ t: 'image', img, style });
            return;
        }
        const web = /^https?:/i.test(href);
        text(`[Image: ${alt || href.split('/').pop() || 'picture'}]`, {
            ...style, italic: true, color: GREY, link: style.link || (web ? href : undefined),
        });
    };

    const htmlNode = (node, style) => {
        if (node.nodeType === 3) {
            text(node.nodeValue, style);
            return;
        }
        if (node.nodeType !== 1) return;
        const tag = node.localName;
        if (tag === 'script' || tag === 'style' || tag === 'template') return;
        if (tag === 'br') {
            atoms.push({ t: 'br' });
            return;
        }
        if (tag === 'img') {
            image(node.getAttribute('src') || '', node.getAttribute('alt') || '', style);
            return;
        }
        const block = HTML_BLOCKS.test(tag);
        const softBreak = () => {
            const last = atoms.findLast((a) => a.t !== 'space');
            if (last && last.t !== 'br') atoms.push({ t: 'br' });
        };
        if (block) softBreak();
        const next = { ...style, ...HTML_STYLES[tag] };
        if (tag === 'a' && node.getAttribute('href')) next.link = node.getAttribute('href');
        node.childNodes.forEach((c) => htmlNode(c, next));
        if (tag === 'td' || tag === 'th') atoms.push({ t: 'space', style });
        if (block) softBreak();
    };

    const walk = (list, style) => {
        // Inline HTML arrives as separate opening and closing tags around ordinary tokens.
        const open = [];
        const current = () => Object.assign({}, style, ...open.map((o) => o.style));
        for (const tok of list || []) {
            const s = open.length ? current() : style;
            switch (tok.type) {
                case 'checkbox': break; // drawn as the list item's marker
                case 'br': atoms.push({ t: 'br' }); break;
                case 'strong': walk(tok.tokens, { ...s, bold: true }); break;
                case 'em': walk(tok.tokens, { ...s, italic: true }); break;
                case 'del': walk(tok.tokens, { ...s, strike: true }); break;
                case 'link': walk(tok.tokens, { ...s, link: tok.href }); break;
                case 'codespan': text(tok.text, { ...s, mono: true }); break;
                case 'escape': text(tok.text, s); break;
                case 'image': image(tok.href, decodeEntities(tok.text), s); break;
                case 'html': {
                    const m = /^<(\/?)([a-z][a-z0-9]*)/i.exec(tok.text);
                    if (tok.block || !m) {
                        parseHtml(tok.text).body.childNodes.forEach((n) => htmlNode(n, s));
                        break;
                    }
                    const tag = m[2].toLowerCase();
                    if (m[1]) {
                        const at = open.findLastIndex((o) => o.tag === tag);
                        if (at >= 0) open.splice(at, 1);
                    } else if (tag === 'br' || tag === 'img') {
                        parseHtml(tok.text).body.childNodes.forEach((n) => htmlNode(n, s));
                    } else if (tag === 'a') {
                        const href = parseHtml(tok.text).querySelector('a')?.getAttribute('href');
                        open.push({ tag, style: href ? { link: href } : {} });
                    } else if (HTML_STYLES[tag]) {
                        open.push({ tag, style: HTML_STYLES[tag] });
                    }
                    break;
                }
                default:
                    if (tok.tokens) walk(tok.tokens, s);
                    else text(decodeEntities(tok.text ?? tok.raw ?? ''), s);
            }
        }
    };

    walk(tokens, baseStyle);
    while (atoms.length && /^(space|br|break)$/.test(atoms.at(-1).t)) atoms.pop();
    while (atoms.length && /^(space|br)$/.test(atoms[0].t)) atoms.shift();
    return atoms;
}

/* ---------- Pictures ---------- */

function imageHrefs(tokens) {
    const hrefs = new Set();
    marked.walkTokens(tokens, (tok) => {
        if (tok.type === 'image') hrefs.add(tok.href);
        if (tok.type === 'html') {
            parseHtml(tok.text).querySelectorAll('img[src]').forEach((el) => hrefs.add(el.getAttribute('src')));
        }
    });
    return hrefs;
}

/** Decode a picture and embed it, scaled down to at most 2000 px on its longer side. */
async function embedPicture(pdfDoc, src, keepAlpha) {
    const el = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error('Could not read the picture.'));
        i.src = src;
    });
    const w = el.naturalWidth || 300;
    const h = el.naturalHeight || 150;
    const k = Math.min(1, 2000 / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * k));
    canvas.height = Math.max(1, Math.round(h * k));
    canvas.getContext('2d').drawImage(el, 0, 0, canvas.width, canvas.height);
    const embedded = keepAlpha
        ? await pdfDoc.embedPng(canvas.toDataURL('image/png'))
        : await pdfDoc.embedJpg(canvas.toDataURL('image/jpeg', 0.9));
    return { embedded, w: w * 0.75, h: h * 0.75 }; // CSS pixels → points
}

async function loadImages(pdfDoc, tokens, imageFiles) {
    const byName = new Map(imageFiles.map((f) => [f.name.toLowerCase(), f]));
    const images = new Map();
    const missing = [];
    for (const href of imageHrefs(tokens)) {
        let url = '';
        try {
            if (/^data:image\//i.test(href)) {
                images.set(href, await embedPicture(pdfDoc, href, !/^data:image\/jpe?g/i.test(href)));
                continue;
            }
            let name = href.split(/[?#]/)[0].split(/[\\/]/).pop();
            try {
                name = decodeURIComponent(name);
            } catch {
                // not percent-encoded; use it as written
            }
            const file = byName.get(name.toLowerCase());
            if (!file) {
                missing.push(name || href);
                continue;
            }
            url = URL.createObjectURL(file);
            images.set(href, await embedPicture(pdfDoc, url, !/\.jpe?g$/i.test(file.name)));
        } catch {
            missing.push(href.startsWith('data:') ? 'an embedded picture' : href);
        } finally {
            if (url) URL.revokeObjectURL(url);
        }
    }
    return { images, missing };
}

/* ---------- Text measuring ---------- */

async function createTypesetter(pdfDoc, source) {
    const { StandardFonts } = window.PDFLib;
    const std = {
        '': StandardFonts.Helvetica, b: StandardFonts.HelveticaBold,
        i: StandardFonts.HelveticaOblique, bi: StandardFonts.HelveticaBoldOblique,
        m: StandardFonts.Courier, mb: StandardFonts.CourierBold,
        mi: StandardFonts.CourierOblique, mbi: StandardFonts.CourierBoldOblique,
    };
    const fonts = {};
    for (const key of Object.keys(std)) fonts[key] = await pdfDoc.embedFont(std[key]);
    const stdSet = new Set(fonts[''].getCharacterSet());

    let noto = null;
    let notoSet = new Set();
    if ([...cleanText(decodeEntities(source))].some((ch) => ch > '~' && !stdSet.has(ch.codePointAt(0)))) {
        try {
            const { fontkit, bytes } = await loadUnicodeFont();
            pdfDoc.registerFontkit(fontkit);
            // Embedded whole: pdf-lib's runtime subsetting drops glyphs from this font.
            const font = await pdfDoc.embedFont(bytes, { subset: false });
            notoSet = new Set(font.getCharacterSet());
            noto = font;
        } catch {
            // Without it those characters are painted as pictures too.
        }
    }

    const ctx = document.createElement('canvas').getContext('2d');
    const paintFont = (style, px) => `${style.italic ? 'italic ' : ''}${style.bold ? 'bold ' : ''}${px}px ${style.mono ? 'monospace' : 'sans-serif'}`;
    const fontKey = (s) => `${s.mono ? 'm' : ''}${s.bold ? 'b' : ''}${s.italic ? 'i' : ''}`;
    const kindOf = (g) => {
        const cps = [...g].map((ch) => ch.codePointAt(0));
        if (cps.every((c) => stdSet.has(c))) return 'std';
        if (cps.every((c) => notoSet.has(c))) return 'noto';
        return 'paint';
    };

    const widths = new Map(); // `${fontKey}|${kind}|${text}` → width at size 1
    const unitWidth = (textValue, kind, style) => {
        const key = `${fontKey(style)}|${kind}|${textValue}`;
        let w = widths.get(key);
        if (w === undefined) {
            if (kind === 'paint') {
                ctx.font = paintFont(style, 100);
                w = ctx.measureText(textValue).width / 100;
            } else {
                // Character by character: pdf-lib's own measure subtracts kerning it never draws.
                const font = kind === 'noto' ? noto : fonts[fontKey(style)];
                w = [...textValue].reduce((a, ch) => a + font.widthOfTextAtSize(ch, 1000) / 1000, 0);
            }
            widths.set(key, w);
        }
        return w;
    };

    const sizeOf = (style, size) => (style.mono && !style.block ? size * 0.92 : size);

    /** Cut text into pieces that share one font: [{ text, kind, style, size, w }]. */
    const pieces = (textValue, style, size) => {
        const out = [];
        for (const g of graphemes(textValue)) {
            const kind = kindOf(g);
            const last = out.at(-1);
            if (last && last.kind === kind) last.text += g;
            else out.push({ text: g, kind });
        }
        const s = sizeOf(style, size);
        return out.map((p) => ({ ...p, style, size: s, w: unitWidth(p.text, p.kind, style) * s }));
    };

    return {
        fonts,
        getNoto: () => noto,
        pieces,
        paintFont,
        spaceWidth: (style, size) => unitWidth(' ', 'std', style) * sizeOf(style, size),
    };
}

/* ---------- Line breaking ---------- */

function atomPieces(type, atom, size, maxW, maxH) {
    if (atom.t === 'image') {
        const k = Math.min(1, maxW / atom.img.w, maxH / atom.img.h);
        return [{ kind: 'image', img: atom.img, style: atom.style, w: atom.img.w * k, h: atom.img.h * k }];
    }
    return type.pieces(atom.text, atom.style, size);
}

/** Fill lines of at most maxW with atoms. Returns [{ pieces, w, imageH }]. */
function breakLines(type, atoms, size, maxW, maxH) {
    const lines = [];
    let line = { pieces: [], w: 0, imageH: 0 };
    let space = null; // a space waiting to see whether another word fits after it
    let word = [];

    const flush = () => {
        lines.push(line);
        line = { pieces: [], w: 0, imageH: 0 };
        space = null;
    };
    const add = (p) => {
        line.pieces.push(p);
        line.w += p.w;
        if (p.h) line.imageH = Math.max(line.imageH, p.h);
    };
    const endWord = () => {
        if (!word.length) return;
        const w = word.reduce((a, p) => a + p.w, 0);
        const gap = space && line.pieces.length ? space.w : 0;
        if (line.pieces.length && line.w + gap + w > maxW + 0.01) flush();
        else if (gap) add(space);
        space = null;
        if (w <= maxW + 0.01) {
            word.forEach(add);
        } else {
            // Longer than a whole line (a URL, say): break it wherever the line ends.
            for (const p of word) {
                if (p.kind === 'image') {
                    if (line.pieces.length && line.w + p.w > maxW) flush();
                    add(p);
                    continue;
                }
                for (const g of graphemes(p.text)) {
                    for (const q of type.pieces(g, p.style, size)) {
                        if (line.pieces.length && line.w + q.w > maxW) flush();
                        add(q);
                    }
                }
            }
        }
        word = [];
    };

    for (const atom of atoms) {
        if (atom.t === 'space') {
            endWord();
            space = { kind: 'std', text: ' ', style: atom.style, size: type.pieces(' ', atom.style, size)[0].size, w: type.spaceWidth(atom.style, size) };
        } else if (atom.t === 'break') {
            endWord();
        } else if (atom.t === 'br') {
            endWord();
            flush();
        } else {
            word.push(...atomPieces(type, atom, size, maxW, maxH));
        }
    }
    endWord();
    if (line.pieces.length || !lines.length) lines.push(line);
    return lines;
}

/** Join neighbours that share a font and style, so copied text keeps whole phrases together. */
function mergePieces(list) {
    const out = [];
    list.forEach((p, i) => {
        const last = out.at(-1);
        const next = list[i + 1];
        const same = last && last.style === p.style && last.size === p.size && p.kind !== 'image' && last.kind !== 'image';
        if (same && last.kind === p.kind) {
            last.text += p.text;
            last.w += p.w;
        } else if (same && last.kind === 'paint' && p.text === ' ' && next?.kind === 'paint' && next.style === p.style) {
            last.text += ' '; // one picture for a run of painted words, not one each
            last.w += p.w;
        } else {
            out.push({ ...p });
        }
    });
    return out;
}

/* ---------- Page layout ---------- */

class Layout {
    constructor(pdfDoc, type, images, pageSize) {
        this.doc = pdfDoc;
        this.type = type;
        this.images = images;
        [this.pageW, this.pageH] = pageSize;
        this.bottom = MARGIN_BOTTOM;
        this.gap = 0; // blank space owed before the next thing drawn
        this.lastBars = [];
        this.links = [];
        this.anchors = new Map(); // heading slug → { page, y }
        this.painted = new Map();
        this.newPage();
    }

    get usableH() {
        return this.pageH - MARGIN_TOP - this.bottom;
    }

    newPage() {
        this.page = this.doc.addPage([this.pageW, this.pageH]);
        this.y = this.pageH - MARGIN_TOP;
        this.atTop = true;
        this.gap = 0;
    }

    space(h) {
        this.gap = Math.max(this.gap, h);
    }

    /** Start a new page unless h more points fit on this one. */
    ensure(h) {
        if (!this.atTop && this.y - this.gap - h < this.bottom) this.newPage();
    }

    /** Claim the next h points down the page and return the y of their top edge. */
    take(h, box) {
        this.ensure(h);
        if (this.gap && !this.atTop) {
            this.drawBars(box.bars.filter((b) => this.lastBars.includes(b)), this.y, this.gap);
            this.y -= this.gap;
        }
        this.gap = 0;
        const top = this.y;
        this.drawBars(box.bars, top, h);
        this.lastBars = box.bars;
        this.y -= h;
        this.atTop = false;
        return top;
    }

    drawBars(bars, top, h) {
        for (const x of bars) this.rect(x, top, 2.5, h, RULE);
    }

    rect(x, top, w, h, color) {
        this.page.drawRectangle({ x, y: top - h, width: w, height: h, color: hexToRgb(color) });
    }

    lineHeight(line, size) {
        return Math.max(size * LEADING, line.imageH ? line.imageH + size * 0.5 : 0);
    }

    async inline(atoms, box, { size = BODY, align = 'left' } = {}) {
        if (!atoms.length) return;
        const lines = breakLines(this.type, atoms, size, box.w, this.usableH - 20);
        // Avoid leaving the first line of a paragraph alone at the foot of a page.
        if (lines.length > 2) this.ensure(this.lineHeight(lines[0], size) + this.lineHeight(lines[1], size));
        for (const line of lines) {
            const h = this.lineHeight(line, size);
            const top = this.take(h, box);
            await this.drawLine(line, box, top, h, size, align);
        }
    }

    async drawLine(line, box, top, h, size, align) {
        const base = top - h + size * (LEADING - 1) / 2 + size * 0.22;
        if (box.marker) {
            const draw = box.marker;
            box.marker = null;
            await draw(base, size);
        }
        const free = box.w - line.w;
        const x = box.x + (align === 'center' ? free / 2 : align === 'right' ? free : 0);
        await this.drawPieces(line.pieces, x, base);
    }

    async drawPieces(list, startX, base) {
        const merged = mergePieces(list);
        // Backgrounds of inline code go down first, so they never cover a neighbouring letter.
        let x = startX;
        for (const p of merged) {
            if (p.style.mono && !p.style.block && p.kind !== 'image') {
                this.rect(x - 1.5, base + p.size * 0.92, p.w + 3, p.size * 1.24, CODE_BG);
            }
            x += p.w;
        }
        x = startX;
        for (const p of merged) {
            await this.drawPiece(p, x, base);
            x += p.w;
        }
    }

    async drawPiece(p, x, base) {
        const { style, w, size } = p;
        if (p.kind === 'image') {
            this.page.drawImage(p.img.embedded, { x, y: base, width: w, height: p.h });
            if (style.link) this.links.push({ page: this.page, href: style.link, x, y: base, w, h: p.h });
            return;
        }
        const color = style.color || (style.link ? LINK : INK);

        if (p.kind === 'paint') {
            const pic = await this.paint(p.text, style, size, color);
            this.page.drawImage(pic.embedded, { x: x - pic.pad * size, y: base - pic.descent * size, width: pic.w * size, height: pic.h * size });
        } else if (p.kind === 'noto') {
            // Noto Sans is bundled in one weight, so bold is thickened and italic is slanted.
            const L = window.PDFLib;
            const rgb = hexToRgb(color);
            this.page.pushOperators(
                L.pushGraphicsState(),
                L.setTextRenderingMode(style.bold ? L.TextRenderingMode.FillAndOutline : L.TextRenderingMode.Fill),
                L.setLineWidth(size * 0.03),
                L.setStrokingRgbColor(rgb.red, rgb.green, rgb.blue),
            );
            this.page.drawText(p.text, { x, y: base, size, font: this.type.getNoto(), color: rgb, ...(style.italic ? { ySkew: L.degrees(12) } : {}) });
            this.page.pushOperators(L.popGraphicsState());
        } else {
            const key = `${style.mono ? 'm' : ''}${style.bold ? 'b' : ''}${style.italic ? 'i' : ''}`;
            this.page.drawText(p.text, { x, y: base, size, font: this.type.fonts[key], color: hexToRgb(color) });
        }

        if (style.strike) this.rect(x, base + size * 0.3, w, 0.6, color);
        if (style.link) {
            this.rect(x, base - size * 0.13, w, 0.45, color);
            this.links.push({ page: this.page, href: style.link, x, y: base - size * 0.25, w, h: size * 1.2 });
        }
    }

    /** Draw text with the device's own fonts and embed it as a sharp, transparent picture. */
    async paint(textValue, style, size, color) {
        const key = `${textValue}|${style.bold ? 'b' : ''}${style.italic ? 'i' : ''}${style.mono ? 'm' : ''}|${size}|${color}`;
        let pic = this.painted.get(key);
        if (pic) return pic;
        const px = Math.round(size * 4.5); // about 320 dots per inch
        const canvas = document.createElement('canvas');
        let ctx = canvas.getContext('2d');
        ctx.font = this.type.paintFont(style, px);
        const m = ctx.measureText(textValue);
        const pad = Math.ceil(px * 0.15);
        const up = Math.ceil(Math.max(m.actualBoundingBoxAscent, px * 0.7)) + 2;
        const down = Math.ceil(Math.max(m.actualBoundingBoxDescent, px * 0.2)) + 2;
        canvas.width = Math.ceil(m.width) + pad * 2;
        canvas.height = up + down;
        ctx = canvas.getContext('2d');
        ctx.font = this.type.paintFont(style, px);
        ctx.fillStyle = color;
        ctx.fillText(textValue, pad, up);
        pic = {
            embedded: await this.doc.embedPng(canvas.toDataURL('image/png')),
            w: canvas.width / px, h: canvas.height / px, pad: pad / px, descent: down / px,
        };
        this.painted.set(key, pic);
        return pic;
    }

    /* ----- Blocks ----- */

    async blocks(tokens, box, tight = false) {
        for (const tok of tokens || []) await this.block(tok, box, tight);
    }

    async block(tok, box, tight) {
        switch (tok.type) {
            case 'space':
            case 'def':
            case 'checkbox':
                return;
            case 'heading':
                await this.heading(tok, box);
                return;
            case 'paragraph':
            case 'text':
            case 'html': {
                const atoms = inlineAtoms(tok.type === 'html' || !tok.tokens ? [tok] : tok.tokens, this.images, box.style);
                if (!atoms.length) return;
                const centred = tok.type === 'html' && /^\s*<[^>]*align\s*=\s*["']?center|^\s*<center/i.test(tok.text);
                await this.inline(atoms, box, { align: centred ? 'center' : 'left' });
                this.space(tight ? 2 : 8);
                return;
            }
            case 'code':
                await this.code(tok, box);
                return;
            case 'blockquote': {
                this.space(8);
                const inner = { ...box, x: box.x + 14, w: box.w - 14, bars: [...box.bars, box.x], style: { ...box.style, color: GREY } };
                await this.blocks(tok.tokens, inner);
                box.marker = inner.marker;
                this.space(10);
                return;
            }
            case 'list':
                await this.list(tok, box, tight);
                return;
            case 'table':
                await this.table(tok, box);
                return;
            case 'hr': {
                this.space(10);
                const top = this.take(1, box);
                this.rect(box.x, top, box.w, 0.8, RULE);
                this.space(12);
                return;
            }
            default:
                if (tok.tokens) await this.blocks(tok.tokens, box, tight);
                else if (tok.text) await this.inline(inlineAtoms([tok], this.images, box.style), box);
        }
    }

    async heading(tok, box) {
        const size = HEADING_SIZES[tok.depth - 1];
        const atoms = inlineAtoms(tok.tokens, this.images, { ...box.style, bold: true });
        if (!atoms.length) return;
        this.space(size * (tok.depth <= 2 ? 1.1 : 0.9));
        const lines = breakLines(this.type, atoms, size, box.w, this.usableH - 20).length;
        this.ensure(lines * size * LEADING + 48); // keep a heading with what follows it
        await this.inline(atoms, box, { size });

        const plain = atoms.map((a) => (a.t === 'space' ? ' ' : a.text || '')).join('');
        if (!this.title) this.title = plain;
        const slug = slugify(plain);
        let unique = slug;
        for (let n = 1; this.anchors.has(unique); n++) unique = `${slug}-${n}`;
        this.anchors.set(unique, { page: this.page, y: this.y + lines * size * LEADING });

        if (tok.depth <= 2) {
            const top = this.take(3, box);
            this.rect(box.x, top - 1.5, box.w, 0.7, RULE);
        }
        this.gap = 0;
        this.space(tok.depth <= 2 ? 8 : 4);
    }

    async code(tok, box) {
        const size = 9;
        const pad = 8;
        const style = { mono: true, block: true };
        const inner = box.w - pad * 2;
        const lines = [];
        for (const raw of tok.text.replace(/\t/g, '    ').split('\n')) {
            let line = { pieces: [], w: 0 };
            for (const p of this.type.pieces(cleanText(raw), style, size)) {
                if (line.w + p.w <= inner) {
                    line.pieces.push(p);
                    line.w += p.w;
                    continue;
                }
                for (const g of graphemes(p.text)) {
                    const [q] = this.type.pieces(g, style, size);
                    if (line.pieces.length && line.w + q.w > inner) {
                        lines.push(line);
                        line = { pieces: [], w: 0 };
                    }
                    line.pieces.push(q);
                    line.w += q.w;
                }
            }
            lines.push(line);
        }
        const h = size * 1.4;
        // The background is drawn strip by strip so that it can run over a page break; strips
        // overlap slightly, otherwise viewers show hairlines between them.
        const strip = (height, first) => {
            const top = this.take(height, box);
            this.rect(box.x, top + (first ? 0 : 0.4), box.w, height + (first ? 0 : 0.4), CODE_BG);
            return top;
        };
        this.space(6);
        this.ensure(pad + h * Math.min(3, lines.length) + pad);
        strip(pad, true);
        for (const line of lines) {
            this.ensure(h);
            if (this.atTop) strip(pad, true);
            const top = strip(h);
            await this.drawCodeLine(line, box, top - h + size * 0.42, pad, size);
        }
        this.ensure(pad);
        if (!this.atTop) strip(pad);
        this.space(10);
    }

    async drawCodeLine(line, box, base, pad, size) {
        if (box.marker) {
            const draw = box.marker;
            box.marker = null;
            await draw(base, size);
        }
        await this.drawPieces(line.pieces, box.x + pad, base);
    }

    async list(tok, box, nested) {
        const start = Number(tok.start) || (tok.start === 0 ? 0 : 1);
        const label = (i) => `${start + i}.`;
        const widest = tok.ordered ? this.type.pieces(label(tok.items.length - 1), {}, BODY)[0].w : 0;
        const indent = Math.max(18, widest + 9);
        if (!nested) this.space(4);
        for (const [i, item] of tok.items.entries()) {
            const inner = { ...box, x: box.x + indent, w: box.w - indent };
            // Drawn next to the item's first line, on whichever page that lands.
            inner.marker = async (base, size) => {
                if (box.marker) {
                    const outer = box.marker;
                    box.marker = null;
                    await outer(base, size);
                }
                const color = hexToRgb(box.style.color || INK);
                if (item.task) this.checkbox(inner.x - 15, base - 1, item.checked);
                else if (tok.ordered) {
                    const [p] = this.type.pieces(label(i), {}, BODY);
                    await this.drawPiece({ ...p, style: { color: box.style.color } }, inner.x - 6 - p.w, base);
                } else {
                    this.page.drawCircle({ x: inner.x - 9, y: base + size * 0.3, size: 1.7, color });
                }
            };
            await this.blocks(item.tokens, inner, !item.loose);
            if (inner.marker) {
                // An empty item still shows its bullet.
                const h = BODY * LEADING;
                const top = this.take(h, inner);
                await this.drawLine({ pieces: [], w: 0 }, inner, top, h, BODY, 'left');
            }
            this.space(item.loose ? 6 : 2);
        }
        this.space(nested ? 2 : 9);
    }

    checkbox(x, y, checked) {
        const s = 9;
        const ink = hexToRgb(checked ? LINK : GREY);
        this.page.drawRectangle({ x, y, width: s, height: s, borderColor: ink, borderWidth: 0.9, ...(checked ? { color: ink } : {}) });
        if (!checked) return;
        const white = hexToRgb('#ffffff');
        const p = [{ x: x + 2, y: y + 4.6 }, { x: x + 3.9, y: y + 2.5 }, { x: x + 7.2, y: y + 6.8 }];
        this.page.drawLine({ start: p[0], end: p[1], thickness: 1.2, color: white });
        this.page.drawLine({ start: p[1], end: p[2], thickness: 1.2, color: white });
    }

    async table(tok, box) {
        const padX = 6;
        const padY = 3.5;
        const cols = tok.header.length;
        const cells = [
            tok.header.map((c) => inlineAtoms(c.tokens, this.images, { ...box.style, bold: true })),
            ...tok.rows.map((r) => r.map((c) => inlineAtoms(c.tokens, this.images, box.style))),
        ];

        // Like a browser: a column needs at least its longest word and would like its longest line.
        const measure = (size) => {
            const min = new Array(cols).fill(0);
            const max = new Array(cols).fill(0);
            for (const row of cells) {
                row.forEach((atoms, c) => {
                    let word = 0;
                    let line = 0;
                    for (const a of atoms) {
                        if (a.t === 'br') line = 0;
                        if (a.t === 'space') line += this.type.spaceWidth(a.style, size);
                        if (a.t !== 'text' && a.t !== 'image') {
                            word = 0;
                            continue;
                        }
                        const w = atomPieces(this.type, a, size, box.w / cols, 200).reduce((s, p) => s + p.w, 0);
                        word += w;
                        line += w;
                        min[c] = Math.max(min[c], word);
                        max[c] = Math.max(max[c], line);
                    }
                });
            }
            return { min: min.map((w) => w + padX * 2 + 0.5), max: max.map((w) => w + padX * 2 + 0.5) };
        };
        const sum = (a) => a.reduce((s, v) => s + v, 0);

        let size = 9.5;
        let { min, max } = measure(size);
        if (sum(min) > box.w) {
            size = Math.max(6.5, size * (box.w / sum(min)));
            ({ min, max } = measure(size));
        }
        let widths;
        if (sum(max) <= box.w) {
            widths = max;
        } else if (sum(min) <= box.w) {
            const spare = box.w - sum(min);
            const want = sum(max) - sum(min);
            widths = min.map((m, c) => m + spare * ((max[c] - m) / want));
        } else {
            // Too many columns even in small type: share the width, and let long words break.
            const floor = Math.min(box.w / cols, padX * 2 + size * 2);
            const over = sum(min) - floor * cols;
            widths = min.map((m) => floor + (box.w - floor * cols) * (Math.max(0, m - floor) / Math.max(1, over)));
            const k = box.w / sum(widths);
            widths = widths.map((w) => w * k);
        }
        const tableW = sum(widths);
        const lineH = size * 1.4;

        const rows = cells.map((row) => row.map((atoms, c) => breakLines(this.type, atoms, size, widths[c] - padX * 2, this.usableH / 2)));
        // Pictures make a line taller; every cell in the row shares that height.
        const heightsOf = (row) => {
            const n = Math.max(...row.map((l) => l.length));
            return Array.from({ length: n }, (_, i) => Math.max(lineH, ...row.map((l) => (l[i]?.imageH ? l[i].imageH + 4 : 0))));
        };
        const rowHeight = (row) => sum(heightsOf(row)) + padY * 2;

        const drawRow = async (row, header) => {
            const heights = heightsOf(row);
            for (const [i, h] of heights.entries()) {
                const before = i === 0 ? padY : 0;
                const after = i === heights.length - 1 ? padY : 0;
                const top = this.take(h + before + after, box);
                if (header) this.rect(box.x, top + 0.2, tableW, h + before + after + 0.2, CODE_BG);
                let x = box.x;
                for (let c = 0; c < cols; c++) {
                    const line = row[c]?.[i];
                    if (line) {
                        const cell = { x: x + padX, w: widths[c] - padX * 2, marker: c === 0 ? box.marker : null };
                        if (c === 0) box.marker = null;
                        const base = top - before - h + size * 0.42;
                        const free = cell.w - line.w;
                        const align = tok.align[c];
                        const px = cell.x + (align === 'center' ? free / 2 : align === 'right' ? free : 0);
                        if (cell.marker) await cell.marker(base, size);
                        await this.drawPieces(line.pieces, px, base);
                    }
                    x += widths[c];
                }
            }
            this.rect(box.x, this.y + 0.3, tableW, header ? 0.9 : 0.5, header ? '#b5aea2' : RULE);
        };

        const headH = rowHeight(rows[0]);
        this.space(6);
        this.ensure(headH + (rows[1] ? Math.min(rowHeight(rows[1]), 120) : 0));
        await drawRow(rows[0], true);
        for (const row of rows.slice(1)) {
            const h = rowHeight(row);
            if (this.y - h < this.bottom && h + headH < this.usableH) {
                this.newPage();
                await drawRow(rows[0], true);
            }
            await drawRow(row, false);
        }
        this.space(12);
    }

    /* ----- Finishing ----- */

    addLinks() {
        const { PDFString, PDFName } = window.PDFLib;
        const { context } = this.doc;
        for (const l of this.links) {
            const annot = {
                Type: 'Annot', Subtype: 'Link', Border: [0, 0, 0],
                Rect: [l.x, l.y, l.x + l.w, l.y + l.h],
            };
            if (/^(https?|mailto|tel):/i.test(l.href)) {
                let uri = l.href;
                try {
                    uri = new URL(l.href).href; // percent-encodes anything outside ASCII
                } catch {
                    continue;
                }
                annot.A = { Type: 'Action', S: 'URI', URI: PDFString.of(uri.replace(/[\\()]/g, '\\$&')) };
            } else if (l.href.startsWith('#')) {
                let id = l.href.slice(1);
                try {
                    id = decodeURIComponent(id);
                } catch {
                    // use it as written
                }
                const target = this.anchors.get(id.toLowerCase());
                if (!target) continue;
                annot.Dest = [target.page.ref, PDFName.of('XYZ'), null, Math.min(this.pageH, target.y + 10), null];
            } else {
                continue; // links to neighbouring files have nowhere to go in a PDF
            }
            l.page.node.addAnnot(context.register(context.obj(annot)));
        }
    }

    addPageNumbers() {
        const pages = this.doc.getPages();
        const font = this.type.fonts[''];
        pages.forEach((page, i) => {
            const label = `${i + 1} / ${pages.length}`;
            page.drawText(label, { x: (this.pageW - font.widthOfTextAtSize(label, 8.5)) / 2, y: 30, size: 8.5, font, color: hexToRgb(GREY) });
        });
    }
}

/**
 * Convert Markdown text into a PDF.
 * @param {string} source
 * @param {{ pageSize?: 'a4'|'letter', pageNumbers?: boolean, imageFiles?: File[], fallbackTitle?: string }} options
 * @returns {Promise<{ bytes: Uint8Array, pageCount: number, missingImages: string[] }>}
 */
export async function markdownToPdf(source, { pageSize = 'a4', pageNumbers = true, imageFiles = [], fallbackTitle = '' } = {}) {
    const { body, title } = splitFrontMatter(source);
    if (!body.trim()) throw new Error('This file is empty.');
    const tokens = marked.lexer(body, { gfm: true });

    const pdfDoc = await window.PDFLib.PDFDocument.create();
    const { images, missing } = await loadImages(pdfDoc, tokens, imageFiles);
    const type = await createTypesetter(pdfDoc, body);
    const layout = new Layout(pdfDoc, type, images, PAGE_SIZES[pageSize] || PAGE_SIZES.a4);
    await layout.blocks(tokens, { x: MARGIN_X, w: layout.pageW - MARGIN_X * 2, bars: [], style: {}, marker: null });
    layout.addLinks();
    if (pageNumbers) layout.addPageNumbers();

    pdfDoc.setTitle(title || layout.title || fallbackTitle || 'Document', { showInWindowTitleBar: true });
    pdfDoc.setCreator('PDF Studio (lohitkrishnan.com/pdf)');
    const bytes = await pdfDoc.save();
    return { bytes, pageCount: pdfDoc.getPageCount(), missingImages: missing };
}

/** Read a Markdown file as text: UTF-8, or UTF-16 when it is marked as such. */
export async function readMarkdownFile(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let encoding = 'utf-8';
    if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
    else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
    return new TextDecoder(encoding).decode(bytes);
}
