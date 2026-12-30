import createModule from './sf64-web.mjs';
import { createGraphics } from './graphics.js';

// Set to an authorized ROM URL, relative to this file or absolute with CORS enabled.
const ROM_URL = 'https://cdn.jsdelivr.net/gh/wgfwpnew/assetsasd@main/starfox64/Star%20Fox%2064%20(USA)%20(Rev1).z64';
const romSize = 0xC00000;
const canvas = document.querySelector('canvas');
const form = document.querySelector('form');
const romPicker = document.querySelector('#rom-picker');
const romInput = document.querySelector('#rom');
const startButton = document.querySelector('#start');
const status = document.querySelector('#status');
const savePath = '/saves/sf64.n64.us.1.1.bin';

const digitalKeys = new Map([
    ['KeyX', 0x8000], ['KeyZ', 0x4000], ['KeyA', 0x2000], ['Enter', 0x1000],
    ['KeyW', 0x0800], ['KeyS', 0x0400], ['KeyQ', 0x0200], ['KeyE', 0x0100],
    ['KeyD', 0x0020], ['KeyF', 0x0010],
    ['KeyI', 8], ['KeyK', 4], ['KeyJ', 2], ['KeyL', 1],
]);
const padButtons = new Map([
    [0, 0x8000], [2, 0x4000], [6, 0x2000], [9, 0x1000],
    [12, 0x0800], [13, 0x0400], [14, 0x0200], [15, 0x0100],
    [4, 0x0020], [5, 0x0010],
]);
const arrows = ['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp'];
const keys = new Set();
let module;
let audio;
let audioEnd = 0;
let frequency = 32000;
let graphics;
let firstFrame = true;
let running = false;
let started = false;

function setStatus(message, error = false) {
    status.textContent = message;
    status.classList.toggle('error', error);
    if (error) {
        running = false;
        startButton.disabled = started;
    }
}

function updateInput() {
    if (!running) return;
    requestAnimationFrame(updateInput);
    publishInput();
}

function publishInput() {
    if (!running) return;
    const pads = Array.from(navigator.getGamepads?.() ?? []).filter(pad => pad?.mapping === 'standard');
    for (let port = 0; port < 4; port++) {
        const pad = pads[port];
        if (port && !pad) {
            module._set_controller(port, 0x80000000);
        } else {
            module._set_controller(port, controllerState(pad, port === 0));
        }
    }
}

function controllerState(pad, keyboard) {
    let buttons = 0;
    let x = 0;
    let y = 0;
    if (keyboard) {
        for (const key of keys) buttons |= digitalKeys.get(key) ?? 0;
        x = Number(keys.has('ArrowRight')) - Number(keys.has('ArrowLeft'));
        y = Number(keys.has('ArrowUp')) - Number(keys.has('ArrowDown'));
    }
    if (pad) {
        for (const [button, flag] of padButtons) {
            if (pad.buttons[button]?.pressed) buttons |= flag;
        }
        if (pad.axes[3] < -0.5) buttons |= 8;
        if (pad.axes[3] > 0.5) buttons |= 4;
        if (pad.axes[2] < -0.5) buttons |= 2;
        if (pad.axes[2] > 0.5) buttons |= 1;
        if (x === 0 && Math.abs(pad.axes[0]) > 0.14) x = pad.axes[0];
        if (y === 0 && Math.abs(pad.axes[1]) > 0.14) y = -pad.axes[1];
    }
    const magnitude = Math.max(1, Math.hypot(x, y));
    const stickX = Math.round(x * 127 / magnitude) & 0xff;
    const stickY = Math.round(y * 127 / magnitude) & 0xff;
    return buttons | (stickX << 16) | (stickY << 24);
}

window.addEventListener('keydown', event => {
    if (running && (digitalKeys.has(event.code) || arrows.includes(event.code))) {
        keys.add(event.code);
        publishInput();
        event.preventDefault();
    }
});
window.addEventListener('keyup', event => {
    if (keys.delete(event.code)) publishInput();
});
window.addEventListener('blur', () => {
    keys.clear();
    publishInput();
});
canvas.addEventListener('webglcontextlost', () => {
    setStatus('The WebGL context was lost. Reload the page to restart.', true);
});

const browser = {
    initRenderer() {
        try {
            graphics = createGraphics(canvas);
            return 1;
        } catch (error) {
            setStatus(error.message, true);
            return 0;
        }
    },
    draw(heap, base, address) {
        try {
            graphics.draw(heap, base, address);
        } catch (error) {
            setStatus(`Graphics error at 0x${address.toString(16)}: ${error.message}`, true);
            throw error;
        }
    },
    present(origin, horizontal) {
        if (graphics.present(origin, horizontal) && firstFrame) {
            firstFrame = false;
            form.hidden = true;
            setStatus('');
        }
    },
    setFrequency(value) { frequency = value; },
    audioFramesRemaining() {
        return Math.max(0, Math.round((audioEnd - audio.currentTime) * frequency));
    },
    queueAudio(heap, start, samples) {
        if (audio.state !== 'running' || audioEnd - audio.currentTime > 0.1) return;
        const frames = samples >> 1;
        const buffer = audio.createBuffer(2, frames, frequency);
        const left = buffer.getChannelData(0);
        const right = buffer.getChannelData(1);
        for (let frame = 0; frame < frames; frame++) {
            // A native word places the right sample before the left sample.
            left[frame] = heap[start + frame * 2 + 1] / 32768;
            right[frame] = heap[start + frame * 2] / 32768;
        }
        const source = audio.createBufferSource();
        source.buffer = buffer;
        source.connect(audio.destination);
        const when = Math.max(audioEnd, audio.currentTime + 0.025);
        source.start(when);
        audioEnd = when + buffer.duration;
    },
    status: setStatus,
    persistSave(fs) {
        try {
            localStorage.setItem(savePath, btoa(String.fromCharCode(...fs.readFile(savePath))));
        } catch (error) {
            console.warn('Could not persist the game save.', error);
        }
    },
};

function requireIsolation() {
    if (!crossOriginIsolated) {
        throw new Error('WebAssembly threads require cross-origin isolation. Serve this page over HTTPS or localhost with the included headers.');
    }
}

async function prepareRom(bytes) {
    if (bytes.byteLength !== romSize) return false;
    if (!module) {
        module = await createModule({
            browser,
            onAbort: reason => setStatus(`The game stopped: ${reason}`, true),
        });
        module.FS.mkdir('/saves');
        try {
            const save = localStorage.getItem(savePath);
            if (save) module.FS.writeFile(savePath, Uint8Array.from(atob(save), byte => byte.charCodeAt(0)));
        } catch (error) {
            console.warn('Could not read the game save.', error);
        }
    }
    module.FS.writeFile('/selected.rom', new Uint8Array(bytes));
    return module._prepare_rom();
}

async function accessRomCache(url, bytes) {
    try {
        const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('starfox64-web', 1);
            request.onupgradeneeded = () => request.result.createObjectStore('roms');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
            request.onblocked = () => {
                request.onsuccess = () => request.result.close();
                reject(new Error('The ROM cache is blocked.'));
            };
        });
        try {
            return await new Promise((resolve, reject) => {
                const transaction = db.transaction('roms', bytes ? 'readwrite' : 'readonly');
                const store = transaction.objectStore('roms');
                const request = bytes ? store.put(bytes, url) : store.get(url);
                transaction.oncomplete = () => resolve(request.result);
                transaction.onabort = () => reject(transaction.error);
            });
        } finally {
            db.close();
        }
    } catch (error) {
        console.warn('Could not access the ROM cache.', error);
    }
}

function showRomPicker() {
    romPicker.hidden = false;
    romInput.disabled = false;
    startButton.disabled = false;
}

async function loadConfiguredRom() {
    setStatus('Loading ROM…');
    try {
        requireIsolation();
        const url = new URL(ROM_URL, import.meta.url).href;
        const cached = await accessRomCache(url);
        if (!cached || !await prepareRom(cached)) {
            const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
            if (!response.ok) throw new Error(`The ROM server returned HTTP ${response.status}.`);
            const bytes = await response.arrayBuffer();
            if (!await prepareRom(bytes)) {
                throw new Error('Expected a clean 12 MiB Star Fox 64 (USA) Rev 1 ROM.');
            }
            await accessRomCache(url, bytes);
        }
        setStatus('ROM ready. Press Play.');
        startButton.disabled = false;
    } catch (error) {
        setStatus(`Automatic ROM loading failed. ${error.message}`, true);
        showRomPicker();
    }
}

form.addEventListener('submit', async event => {
    event.preventDefault();
    const file = romInput.files[0];
    if (startButton.disabled || (!romPicker.hidden && !file)) return;
    startButton.disabled = true;
    setStatus('Loading the browser port…');
    try {
        requireIsolation();
        if (file && file.size !== romSize) {
            throw new Error('Select the extracted 12 MiB Star Fox 64 (USA) Rev 1 ROM.');
        }
        audio ??= new AudioContext({ latencyHint: 'interactive' });
        await audio.resume();
        if (file && !await prepareRom(await file.arrayBuffer())) {
            throw new Error('Select a clean Star Fox 64 (USA) Rev 1 ROM.');
        }
        started = true;
        running = true;
        updateInput();
        module.callMain([]);
    } catch (error) {
        setStatus(error.message, true);
    }
});

if (ROM_URL) loadConfiguredRom();
else showRomPicker();
