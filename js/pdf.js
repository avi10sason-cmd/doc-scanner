/* Minimal PDF and ZIP writers. No dependencies.
   PDF pages are one image each, plus an optional invisible text layer so the file can be searched. */
'use strict';
const Files = (() => {
  const enc = new TextEncoder();

  async function deflate(bytes) {
    const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }

  // Black and white pages are stored losslessly at 1 bit per pixel: sharper and far smaller than JPEG.
  async function oneBit(img) {
    const { data: d, width: w, height: h } = img, row = (w + 7) >> 3, out = new Uint8Array((row + 1) * h), prev = new Uint8Array(row);
    for (let y = 0; y < h; y++) {
      const o = y * (row + 1); out[o] = 2; // PNG "up" predictor
      for (let b = 0; b < row; b++) {
        let v = 0; for (let k = 0; k < 8; k++) { const x = b * 8 + k; if (x >= w || d[(y * w + x) * 4 + 1] > 127) v |= 128 >> k; }
        out[o + 1 + b] = (v - prev[b]) & 255; prev[b] = v;
      }
    }
    return { bytes: await deflate(out), w, h, bits: 1 };
  }

  const hex = s => { let r = ''; for (let i = 0; i < s.length; i++) r += s.charCodeAt(i).toString(16).padStart(4, '0'); return r; };
  const RTL = /[\u0590-\u08ff]/;
  // PDF text runs are drawn left to right, so right-to-left words are stored reversed; digits inside keep their order.
  const visual = s => RTL.test(s) ? [...s].reverse().join('').replace(/[0-9][0-9.,:\/-]*[0-9]/g, m => [...m].reverse().join('')) : s;

  /* pages: [{img:{bytes,w,h,jpeg|bits}, words:[{t,x,y,w,h}] in image pixels}]
     opts: {size:'a4'|'letter'|'fit', title} -> Blob */
  function pdf(pages, opts = {}) {
    const parts = [], off = []; let pos = 0, n = 0;
    const put = b => { if (typeof b === 'string') b = enc.encode(b); parts.push(b); pos += b.length; };
    const obj = (id, body, stream) => {
      off[id] = pos; put(id + ' 0 obj\n');
      if (stream) { put(`<<${body}/Length ${stream.length}>>\nstream\n`); put(stream); put('\nendstream'); } else put(body);
      put('\nendobj\n');
    };
    put('%PDF-1.5\n'); put(new Uint8Array([37, 226, 227, 207, 211, 10]));
    const CAT = 1, TREE = 2, FONT = 3, CID = 4, DESC = 5, UNI = 6, INFO = 7; n = 7;
    const kids = [], f = v => +v.toFixed(2) + '';
    for (const p of pages) {
      const im = p.img, land = im.w > im.h; let W, H;
      if (opts.size === 'fit') { const k = 842 / Math.max(im.w, im.h); W = im.w * k; H = im.h * k; }
      else { [W, H] = opts.size === 'letter' ? [612, 792] : [595.28, 841.89]; if (land) [W, H] = [H, W]; }
      const k = Math.min(W / im.w, H / im.h), iw = im.w * k, ih = im.h * k, ox = (W - iw) / 2, oy = (H - ih) / 2;
      let c = `q ${f(iw)} 0 0 ${f(ih)} ${f(ox)} ${f(oy)} cm /I Do Q\n`;
      if (p.words && p.words.length) {
        c += 'BT 3 Tr\n';
        for (const w of p.words) {
          const t = visual(w.t); if (!t) continue;
          const fs = Math.max(2, w.h * k * .9), ww = w.w * k, z = ww / (t.length * fs * .5) * 100; // every glyph is half an em wide
          c += `/F ${f(fs)} Tf ${f(z)} Tz 1 0 0 1 ${f(ox + w.x * k)} ${f(oy + ih - (w.y + w.h * .82) * k)} Tm <${hex(t)}> Tj\n`;
        }
        c += 'ET\n';
      }
      const pg = ++n, ct = ++n, xo = ++n; kids.push(pg + ' 0 R');
      obj(pg, `<</Type/Page/Parent ${TREE} 0 R/MediaBox[0 0 ${f(W)} ${f(H)}]/Contents ${ct} 0 R/Resources<</XObject<</I ${xo} 0 R>>/Font<</F ${FONT} 0 R>>>>>>`);
obj(ct, '', enc.encode(c));
      const how = im.bits === 1
        ? `/ColorSpace/DeviceGray/BitsPerComponent 1/Filter/FlateDecode/DecodeParms<</Predictor 15/Colors 1/BitsPerComponent 1/Columns ${im.w}>>`
        : '/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode';
      obj(xo, `/Type/XObject/Subtype/Image/Width ${im.w}/Height ${im.h}${how}`, im.bytes);
    }
    const cmap = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CIDSystemInfo <</Registry(Adobe)/Ordering(UCS)/Supplement 0>> def /CMapName /U def /CMapType 2 def 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfrange <0000> <FFFF> <0000> endbfrange endcmap CMapName currentdict /CMap defineresource pop end end';
    obj(FONT, `<</Type/Font/Subtype/Type0/BaseFont/Arial/Encoding/Identity-H/DescendantFonts[${CID} 0 R]/ToUnicode ${UNI} 0 R>>`);
    obj(CID, `<</Type/Font/Subtype/CIDFontType2/BaseFont/Arial/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor ${DESC} 0 R/DW 500>>`);
    obj(DESC, '<</Type/FontDescriptor/FontName/Arial/Flags 32/FontBBox[0 -200 1000 900]/ItalicAngle 0/Ascent 900/Descent -200/CapHeight 700/StemV 80>>');
    obj(UNI, '', enc.encode(cmap));
    const d = new Date(), z = v => String(v).padStart(2, '0');
    obj(INFO, `<</Title<feff${hex(opts.title || '')}>/CreationDate(D:${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())})>>`);
    obj(TREE, `<</Type/Pages/Count ${kids.length}/Kids[${kids.join(' ')}]>>`);
    obj(CAT, `<</Type/Catalog/Pages ${TREE} 0 R>>`);
    const x = pos; let t = `xref\n0 ${n + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= n; i++) t += String(off[i]).padStart(10, '0') + ' 00000 n \n';
    put(t + `trailer\n<</Size ${n + 1}/Root ${CAT} 0 R/Info ${INFO} 0 R>>\nstartxref\n${x}\n%%EOF`);
    return new Blob(parts, { type: 'application/pdf' });
  }

  const CRC = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  function zip(files) { // [{name, bytes}] stored without compression: the content is already JPEG
    const parts = [], dir = []; let pos = 0;
    for (const f of files) {
      let c = ~0; for (const b of f.bytes) c = CRC[(c ^ b) & 255] ^ (c >>> 8); c = ~c >>> 0;
      const nm = enc.encode(f.name), head = (sig, extra) => {
        const b = new DataView(new ArrayBuffer(sig === 0x04034b50 ? 30 : 46)); let o = 0; const s = v => { b.setUint16(o, v, true); o += 2; }, l = v => { b.setUint32(o, v, true); o += 4; };
        l(sig); if (extra) s(20); s(20); s(0x800); s(0); s(0); s(0x5a21); l(c); l(f.bytes.length); l(f.bytes.length); s(nm.length); s(0);
        if (extra) { s(0); s(0); s(0); l(0); l(pos); } return new Uint8Array(b.buffer);
      };
      dir.push(head(0x02014b50, true), nm); const h = head(0x04034b50); parts.push(h, nm, f.bytes); pos += h.length + nm.length + f.bytes.length;
    }
    const size = dir.reduce((a, b) => a + b.length, 0), e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, size, true); e.setUint32(16, pos, true);
    return new Blob([...parts, ...dir, new Uint8Array(e.buffer)], { type: 'application/zip' });
  }

  return { pdf, zip, oneBit };
})();
