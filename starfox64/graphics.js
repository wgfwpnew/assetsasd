import { executeDisplayList } from 'n64js/graphics/display_list.js';
import { GBI1 } from 'n64js/graphics/microcodes/gbi1.js';
import { Renderer } from 'n64js/graphics/renderer.js';
import { RSPState } from 'n64js/graphics/rsp_state.js';

export function createGraphics(canvas) {
    const gl = canvas.getContext('webgl2', { alpha: false });
    if (!gl) throw new Error('WebGL 2 is unavailable in this browser.');

    const ram = new Uint32Array(0x800000 / 4);
    const memory = new DataView(ram.buffer);
    const hardware = {
        cachedMemDevice: { u8: new Uint8Array(ram.buffer) },
        timeline: { addEvent() {} },
    };
    globalThis.n64js = { hardware: () => hardware, warn: console.warn };
    const state = new RSPState();
    const renderer = new Renderer(gl, state, 320, 240);
    const microcode = new GBI1(state, memory);
    microcode.renderer = renderer;
    let submitted = false;

    return {
        draw(heap, base, address) {
            // The recompiler stores each N64 word in native byte order. F3DEX and TMEM
            // share a big-endian snapshot, including texture bytes read through Uint8Array.
            const source = new Uint32Array(heap.buffer, base, ram.length);
            for (let i = 0; i < source.length; i++) {
                const word = source[i];
                ram[i] = (word >>> 24) | ((word >>> 8) & 0xff00) |
                    ((word & 0xff00) << 8) | (word << 24);
            }
            state.reset(memory, address);
            renderer.newFrame();
            if (executeDisplayList(state, microcode)) {
                throw new Error('F3DEX list is waiting for a command update.');
            }
            submitted = true;
        },

        present(origin, horizontal) {
            if (!horizontal || !submitted) {
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                gl.disable(gl.SCISSOR_TEST);
                gl.clearColor(0, 0, 0, 1);
                gl.clear(gl.COLOR_BUFFER_BIT);
                return false;
            }
            renderer.copyBackBufferToFrontBuffer(origin & 0x00fffffe);
            return true;
        },
    };
}
