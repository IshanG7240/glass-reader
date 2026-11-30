// For the standalone browser extension (scripts/build-userscript.js): the reader runs
// inside a web page there, where it can't start workers or add <script> files, so what
// the desktop app loads on demand is carried along instead.
import * as pdfWorker from '../node_modules/pdfjs-dist/build/pdf.worker.mjs';
import mammoth from '../node_modules/mammoth/mammoth.browser.min.js';
import JSZip from '../node_modules/jszip/dist/jszip.min.js';

globalThis.pdfjsWorker = pdfWorker; // pdf.js then does its work on the page's own thread
// JSZip (EPUB, Word) calls this old non-standard function; a content script lacks it.
globalThis.setImmediate ??= (fn, ...args) => setTimeout(fn, 0, ...args);
window.mammoth = mammoth; // Word
window.JSZip = JSZip; // EPUB
