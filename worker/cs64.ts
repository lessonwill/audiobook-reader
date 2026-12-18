/* Adapted from node-edge-tts/dist/drm.js for Web Crypto.
MIT License

Copyright (c) 2022 SchneeHertz

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
const COEFFICIENTS = [
    [0xE82E91B1, 0xB32700D0],
    [0x44DE24C6, 0x88DFF51D],
    [0x3BEB65BC, 0x29514038],
    [0xC89C5933, 0xB328CBDF],
    [0x8D1EC211, 0xD405B4D5],
    [0x314EF5D5, 0x26E55F3C],
    [0xE92491B1, 0x607801C6],
    [0xF0A5B9D5, 0x82B2C1FB],
    [0x06064CF3, 0xFA51A3DA],
    [0xDA79FA60, 0x207CC464],
    [0xBED20560, 0x3C3C74F3],
    [0x89F9C9F8, 0xD2D14B61],
    [0x35FA38C6, 0xBB04A2C1],
    [0xCB49E3C6, 0xC5626167],
];
const mul = Math.imul;
const rol16 = (x: number) => ((x << 16) | (x >>> 16)) >>> 0;
export function cs64Digest(data: Uint8Array, shaDigest: DataView) {
    const keyA = (shaDigest.getUint32(0, true) | 1) >>> 0;
    const keyB = (shaDigest.getUint32(4, true) | 1) >>> 0;
    const factors = [
        mul(keyA, 0x82893933) >>> 0,
        mul(keyB, 0x82893933) >>> 0,
    ];
    const terms = COEFFICIENTS.map(([coefficient], i) => mul(coefficient, factors[i % 2]) >>> 0);
    const offsets = COEFFICIENTS.map(([, offset]) => offset);
    const padded = new Uint8Array(Math.ceil((data.length + 1) / 8) * 8);
    padded.set(data, 1);
    const view = new DataView(padded.buffer);
    for (let i = 0; i < padded.length / 4; i++) {
        const word = view.getUint32(i * 4, true);
        let term = mul(word, i % 2 === 0 ? keyA : keyB);
        let offset = mul(rol16(word), i % 2 === 0 ? 0xEF0569FB : 0xC31713DB);
        if (i === 0) {
            term = (term + mul(0xF2F90B1A, factors[0])) >>> 0;
            offset = (offset + 0x0B1A0000) >>> 0;
        }
        terms.push(term >>> 0);
        offsets.push(offset >>> 0);
    }
    let swapAcc = 0;
    let swapLast = 0;
    let state = 0;
    let acc = 0;
    for (let i = 0; i < terms.length; i += 2) {
        const x = terms[i];
        const y = terms[i + 1];
        let t = rol16((offsets[i] + x) >>> 0);
        let q = mul(t, 0x76F50F34);
        swapAcc += (mul(rol16(q), 0xC3EFEA97) + q) >>> 0;
        t = rol16((offsets[i + 1] + y) >>> 0);
        q = mul(t, 0x1881CE3C);
        swapLast = (mul(rol16(q), 0x35BD1EC9) + q) >>> 0;
        swapAcc = (swapAcc + swapLast) >>> 0;
        state = (mul(state, keyA) + x) >>> 0;
        for (const k of [
            0xCF98B111,
            0x87085B9F,
            0x12CEB96D,
            0x257E1D83,
        ]) {
            state = mul(rol16(state), k) >>> 0;
        }
        acc += state;
        t = (mul(state, keyB) + y) >>> 0;
        t = mul(rol16(t), 0xA27416F5) >>> 0;
        t = mul(rol16(t), 0xD38396FF) >>> 0;
        state = mul(rol16(mul(rol16(t), 0x7C932B89)), 0xBFA49F69) >>> 0;
        acc = (acc + state) >>> 0;
    }
    const result = new DataView(new ArrayBuffer(8));
    result.setUint32(0, swapLast ^ state, true);
    result.setUint32(4, swapAcc ^ acc, true);
    return result.buffer;
}
