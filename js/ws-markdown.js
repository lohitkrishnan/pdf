import { formatBytes, downloadBlob, isImageFile, isMarkdownFile } from './pdf-utils.js';
import { openPreviewModal } from './preview-modal.js';
import { createZip } from './zip.js';
import { markdownToPdf, readMarkdownFile } from './markdown-pdf.js';

const SAMPLE = `# Weekend trip plan

A short sample that shows what **Markdown** can do. Edit your own notes in any app, then drop the \`.md\` file here.

## Before we leave

- [x] Book the train
- [x] Share the plan with *everyone*
- [ ] Pack the charger

## Budget

| Item | Who pays | Cost |
| :--- | :---: | ---: |
| Train tickets | Asha | ₹1,240 |
| Homestay, two nights | Ravi | ₹5,600 |
| Food | Shared | ₹2,000 |

## Good to know

1. Check-in opens at noon.
2. The last bus leaves at 21:15.

> Carry cash. The nearest ATM is 6 km away.

\`\`\`
Day 1  Arrive, lake walk, early dinner
Day 2  Sunrise trek, homestay lunch
\`\`\`

Written with [Markdown](https://commonmark.org/help/).
`;

const isPicture = (f) => isImageFile(f) || /^image\//i.test(f.type || '') || /\.(gif|svg)$/i.test(f.name || '');

export function initMarkdownWorkspace({ root, toast, handoffToOrganizer, handoffToEditor }) {
    const state = {
        items: [], // { id, name, text, bytes, pageCount, missing, error }
        pictures: [], // image files that documents may refer to by name
    };
    let nextId = 1;
    let run = 0; // increases with every conversion pass; an older pass stops when it falls behind

    const $ = (id) => root.querySelector(`#${id}`);
    const dropzone = $('md-dropzone');
    const fileInput = $('md-file-input');
    const sampleBtn = $('md-sample-btn');
    const clearBtn = $('md-clear-btn');
    const emptyState = $('md-empty-state');
    const list = $('md-list');
    const sizeSelect = $('md-page-size');
    const numbersCb = $('md-page-numbers');
    const downloadBtn = $('md-download-btn');
    const sendOrgBtn = $('md-send-organizer-btn');
    const sendEditBtn = $('md-send-editor-btn');

    // Phones often don't know what a .md file is and grey it out in the picker, so there the
    // picker shows every file and handleFiles() checks the names.
    if (window.matchMedia?.('(pointer: coarse)').matches) fileInput.removeAttribute('accept');

    const ready = () => state.items.filter((it) => it.bytes);

    /** Output names, with "(2)" added when two files share one. */
    function outputs() {
        const used = new Set();
        return ready().map((it) => {
            const base = it.name.replace(/\.(md|markdown|mdown|mkd)$/i, '') || 'document';
            let name = `${base}.pdf`;
            for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n}).pdf`;
            used.add(name.toLowerCase());
            return { item: it, name, bytes: it.bytes };
        });
    }

    function render() {
        const done = outputs();
        emptyState.hidden = state.items.length > 0;
        clearBtn.disabled = state.items.length === 0;
        const waiting = state.items.some((it) => !it.bytes && !it.error);
        downloadBtn.disabled = done.length === 0 || waiting;
        sendOrgBtn.disabled = downloadBtn.disabled;
        sendEditBtn.disabled = downloadBtn.disabled;
        downloadBtn.textContent = done.length > 1 ? `Download ${done.length} PDFs (.zip)` : 'Download PDF';

        list.replaceChildren(...state.items.map((it) => {
            const out = done.find((o) => o.item === it);
            const card = document.createElement('div');
            card.className = `queue-card ${it.error ? 'is-error' : ''} ${out ? 'is-done' : ''}`;
            card.innerHTML = `
                <div class="queue-card-main">
                    <div class="queue-card-title-row"><strong class="queue-filename"></strong></div>
                    <div class="queue-status"></div>
                    <div class="queue-status md-note" hidden></div>
                </div>
                <div class="queue-card-btns">
                    <button type="button" class="btn btn-ghost btn-sm js-preview">Preview</button>
                    <button type="button" class="btn btn-secondary btn-sm js-download">Download</button>
                    <button type="button" class="btn btn-ghost btn-sm js-remove" aria-label="Remove" title="Remove">✕</button>
                </div>`;
            const name = card.querySelector('.queue-filename');
            name.textContent = out ? out.name : it.name;
            name.title = name.textContent;
            const status = card.querySelector('.queue-status');
            if (it.error) {
                status.classList.add('is-error');
                status.textContent = it.error;
            } else if (out) {
                status.textContent = `${it.pageCount} page${it.pageCount === 1 ? '' : 's'} · ${formatBytes(it.bytes.byteLength)}`;
            } else {
                status.textContent = 'Converting…';
            }
            if (out && it.missing.length) {
                const note = card.querySelector('.md-note');
                note.hidden = false;
                const names = it.missing.slice(0, 3).join(', ');
                const more = it.missing.length > 3 ? ` and ${it.missing.length - 3} more` : '';
                note.textContent = `Pictures not included: ${names}${more}. Add the picture files here to include them.`;
            }
            const preview = card.querySelector('.js-preview');
            const download = card.querySelector('.js-download');
            preview.disabled = !out;
            download.disabled = !out;
            preview.addEventListener('click', () => openPreviewModal({ bytes: out.bytes, filename: out.name }));
            download.addEventListener('click', () => downloadBlob(out.bytes, out.name));
            card.querySelector('.js-remove').addEventListener('click', () => {
                state.items = state.items.filter((x) => x !== it);
                render();
            });
            return card;
        }));
    }

    /** Convert every item that has no PDF yet. */
    async function convert() {
        const mine = ++run;
        render();
        for (const it of [...state.items]) {
            if (it.bytes || it.error) continue;
            let result;
            try {
                result = await markdownToPdf(it.text, {
                    pageSize: sizeSelect.value,
                    pageNumbers: numbersCb.checked,
                    imageFiles: state.pictures,
                    fallbackTitle: it.name,
                });
            } catch (err) {
                result = { error: err?.message || 'Could not convert this file.' };
            }
            if (mine !== run) return; // settings or files changed meanwhile; a newer pass has it
            it.bytes = result.bytes || null;
            it.pageCount = result.pageCount || 0;
            it.missing = result.missingImages || [];
            it.error = result.error || '';
            render();
        }
    }

    function reconvertAll() {
        for (const it of state.items) {
            it.bytes = null;
            it.error = '';
        }
        convert();
    }

    async function handleFiles(fileList) {
        const files = Array.from(fileList || []);
        const docs = files.filter(isMarkdownFile);
        const pictures = files.filter((f) => !isMarkdownFile(f) && isPicture(f));
        if (!docs.length && !pictures.length) {
            toast('Please drop or select .md files.', 'warn');
            return;
        }
        for (const f of docs) {
            const item = { id: nextId++, name: f.name, text: '', bytes: null, pageCount: 0, missing: [], error: '' };
            try {
                item.text = await readMarkdownFile(f);
            } catch {
                item.error = 'Could not read this file.';
            }
            state.items.push(item);
        }
        if (pictures.length) {
            const names = new Set(pictures.map((f) => f.name.toLowerCase()));
            state.pictures = [...state.pictures.filter((f) => !names.has(f.name.toLowerCase())), ...pictures];
            if (!state.items.length) toast('Pictures added. Now add the .md file that uses them.', 'info');
            for (const it of state.items) if (it.missing.length) it.bytes = null;
        }
        await convert();
    }

    dropzone.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            fileInput.click();
        }
    });
    dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dropzone.classList.add('is-dragover');
    });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('is-dragover'));
    dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropzone.classList.remove('is-dragover');
        handleFiles(e.dataTransfer.files);
    });
    fileInput.addEventListener('click', (e) => e.stopPropagation());
    fileInput.addEventListener('change', () => {
        handleFiles(fileInput.files);
        fileInput.value = '';
    });

    sizeSelect.addEventListener('change', reconvertAll);
    numbersCb.addEventListener('change', reconvertAll);

    sampleBtn.addEventListener('click', () => handleFiles([new File([SAMPLE], 'weekend-trip.md', { type: 'text/markdown' })]));
    clearBtn.addEventListener('click', () => {
        run++;
        state.items = [];
        state.pictures = [];
        render();
    });

    downloadBtn.addEventListener('click', () => {
        const done = outputs();
        if (done.length === 1) {
            downloadBlob(done[0].bytes, done[0].name);
        } else if (done.length > 1) {
            downloadBlob(createZip(done.map((o) => ({ name: o.name, data: o.bytes }))), `markdown_${done.length}_pdfs.zip`, 'application/zip');
        }
    });
    sendOrgBtn.addEventListener('click', () => handoffToOrganizer(outputs().map(({ name, bytes }) => ({ name, bytes }))));
    sendEditBtn.addEventListener('click', () => {
        const [first] = outputs();
        if (first) handoffToEditor({ name: first.name, bytes: first.bytes });
    });

    render();
    return { handleFiles };
}
