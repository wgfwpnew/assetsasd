import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from '../build/web/test-deps/node_modules/playwright-core/index.mjs';

const [rom, url = 'http://127.0.0.1:8000/'] = process.argv.slice(2);
assert(rom, 'Pass the path to an extracted US v1.1 ROM as the first argument.');
const browser = await chromium.launch({
    executablePath: process.env.SF64_CHROME ?? '/usr/bin/google-chrome-stable',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader', '--use-angle=swiftshader'],
});
const page = await browser.newPage({ viewport: { width: 720, height: 640 } });
page.setDefaultTimeout(30000);
const errors = [];
let romUrl = '';
page.on('pageerror', error => { errors.push(error.message); console.log(error.stack); });
page.on('console', message => {
    if (message.type() === 'error') { errors.push(message.text()); console.log('console error', message.text()); }
    if (message.type() === 'warning') console.log('warning', message.text());
});
await page.addInitScript(() => {
    globalThis.gamepad = { mapping: 'standard', buttons: Array.from({length: 17}, () => ({pressed:false})), axes: [0,0,0,0] };
    navigator.getGamepads = () => [gamepad, null, null, null];
    globalThis.pcmBuffers = 0;
    globalThis.sf64 = null;
    globalThis.audioResumes = [];
    const resume = AudioContext.prototype.resume;
    AudioContext.prototype.resume = function () {
        audioResumes.push(navigator.userActivation.isActive);
        return resume.call(this);
    };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
        if (this.buffer.getChannelData(0).some(sample => sample !== 0)) pcmBuffers++;
        return start.apply(this, args);
    };
});
await page.route('**/browser.js', async route => {
    const source = await readFile(new URL('../dist/browser.js', import.meta.url), 'utf8');
    const config = /^const ROM_URL = .*;$/m;
    const draw = 'graphics.draw(heap, base, address);';
    assert(config.test(source));
    assert(source.includes(draw));
    // Read US v1.1 game variables from the RAM passed to the renderer.
    const body = source.replace(config, () => `const ROM_URL = ${JSON.stringify(romUrl)};`).replace(
        draw,
        `const read = new DataView(heap.buffer, base, 0x800000);
        const word = addr => read.getInt32(addr - 0x80000000, true);
        const player = word(0x80178280) >>> 0;
        globalThis.sf64 = {
            game: word(0x80177834), play: word(0x80177854), cutscene: word(0x801B82C4),
            menuState: word(0x801B912C), menuCursor: word(0x801B91A4), locked: word(0x800DD8B4),
            pauseEnabled: word(0x801779BC), hold: word(0x800DD880) >>> 16,
            level: word(0x80178234), frame: word(0x80177DB0), drawMode: word(0x80177898),
            player: (player >>> 24) === 0x80 ? word(player + 0x1c8) : 0,
            x: (player >>> 24) === 0x80 ? read.getFloat32((player & 0x7fffff) + 0x74, true) : 0,
            shots: Array.from({length: 16}, (_, i) => read.getUint8(0x174053 + i * 0x70)).filter(Boolean).length,
        };
        graphics.draw(heap, base, address);`);
    await route.fulfill({ contentType: 'text/javascript', body });
});

async function state() { return page.evaluate(() => globalThis.sf64); }
async function waitFor(predicate, options = {}) {
    try {
        await page.waitForFunction(predicate, undefined, options);
    } catch (error) {
        console.log('last state', await state(), await page.locator('#status').textContent());
        throw error;
    }
}
async function key(name) {
    await page.keyboard.down(name);
    await page.waitForTimeout(750);
    await page.keyboard.up(name);
    await page.waitForTimeout(250);
}
async function pressGamepadA() {
    const mask = 0x8000;
    const originalGame = (await state()).game;
    await page.evaluate(() => gamepad.buttons[0].pressed = true);
    try {
        await page.waitForFunction(({ mask, originalGame }) =>
            (sf64.hold & mask) !== 0 || sf64.game !== originalGame, { mask, originalGame }, { timeout: 5000 });
    } finally {
        await page.evaluate(() => gamepad.buttons[0].pressed = false);
    }
    await page.waitForFunction(mask => (sf64.hold & mask) === 0, mask, { timeout: 5000 });
}
async function capture(name) {
    console.log(name, JSON.stringify(await state()));
    await page.locator('#display').screenshot({ path: 'build/web/smoke-' + name + '.png' });
}
async function boot() {
    await page.locator('#rom').setInputFiles(rom);
    await page.click('#start');
}

async function checkAutomaticRom() {
    romUrl = './smoke-rom.z64';
    const expectedUrl = new URL(romUrl, page.url()).href;
    let requests = 0;
    let body = Buffer.alloc(0xc00000);
    body.writeUInt32BE(0x80371240);
    await page.route(expectedUrl, route => {
        requests++;
        return route.fulfill({ contentType: 'application/octet-stream', body });
    });

    await page.reload();
    await waitFor(() => document.querySelector('#status').textContent.includes('Expected a clean'));
    assert.equal(requests, 1);
    assert(await page.locator('#rom').isVisible());
    await boot();
    await waitFor(() => sf64?.game === 2);

    body = await readFile(rom);
    for (let visit = 0; visit < 2; visit++) {
        await page.reload();
        await waitFor(() => document.querySelector('#status').textContent === 'ROM ready. Press Play.');
        assert.equal(requests, 2, 'Only the first successful visit should download the ROM');
        assert(await page.locator('#rom').isHidden());
        assert.equal(await state(), null);
        assert.deepEqual(await page.evaluate(() => audioResumes), []);
        await page.click('#start');
        await waitFor(() => sf64?.game === 2);
        assert.deepEqual(await page.evaluate(() => audioResumes), [true]);
    }
    console.log('PASS: invalid download falls back to file selection, automatic ROM waits for Play, reload uses IndexedDB');
}

try {
    await page.goto(url);
    assert(await page.evaluate(() => crossOriginIsolated));
    await checkAutomaticRom();
    romUrl = '';
    await page.reload();
    await page.locator('#rom').setInputFiles({
        name: 'invalid.z64',
        mimeType: 'application/octet-stream',
        buffer: Buffer.alloc(0xc00000),
    });
    await page.click('#start');
    await waitFor(() => document.querySelector('#status')?.textContent.includes('Select a clean'));
    await boot();
    await waitFor(() => sf64?.game === 2 && sf64.drawMode === 1 && sf64.locked === 0);
    if ((await state()).cutscene !== 0) await key('Enter');
    await waitFor(() => sf64?.game === 2 && sf64.drawMode === 1 && sf64.cutscene === 0 && sf64.locked === 0);
    await capture('title');
    for (let i = 0; i < 4 && (await state()).game === 2; i++) {
        await key(i % 2 ? 'Enter' : 'x');
    }
    await waitFor(() => sf64?.game === 3 && sf64.menuState === 1);
    await capture('main-menu');
    if ((await state()).menuCursor !== 1) {
        await page.keyboard.down('ArrowDown');
        try {
            await waitFor(() => sf64?.menuCursor === 1);
        } finally {
            await page.keyboard.up('ArrowDown');
        }
    }
    for (let i = 0; i < 3 && (await state()).game === 3; i++) {
        await pressGamepadA();
        await page.waitForTimeout(1300);
    }
    await waitFor(() => sf64?.game === 7 && sf64.play === 2 && sf64.level === 10 && sf64.player === 3, { timeout: 90000 });
    await capture('training');
    const before = await state();
    await page.keyboard.down('ArrowRight');
    await page.keyboard.down('x');
    await waitFor(() => sf64?.shots > 0);
    await page.waitForTimeout(450);
    await page.keyboard.up('ArrowRight');
    await page.keyboard.up('x');
    const after = await state();
    assert(Math.abs(after.x - before.x) > 10, 'Arwing should respond to steering');
    assert(after.frame > before.frame, 'Gameplay should advance');
    await capture('steering');
    await waitFor(() => sf64?.pauseEnabled);
    await key('Enter');
    await waitFor(() => sf64?.play === 100);
    await capture('paused');
    assert(await page.evaluate(() => pcmBuffers > 100));
    const save = await page.evaluate(() => localStorage.getItem('/saves/sf64.n64.us.1.1.bin'));
    assert.equal(Buffer.from(save, 'base64').length, 512);
    await page.reload();
    await boot();
    await waitFor(() => sf64?.game === 2);
    assert.equal(await page.evaluate(() => localStorage.getItem('/saves/sf64.n64.us.1.1.bin')), save);
    assert.deepEqual(errors, []);
    console.log('PASS: title, gamepad menu selection, Training, keyboard steering/fire/pause, PCM, save reload');
} finally {
    await browser.close();
}
