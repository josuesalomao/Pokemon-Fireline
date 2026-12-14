// Gera o save inicial do FireRed a partir de um save-modelo:
// troca nome do jogador, gênero e nome do rival (Gary) e recalcula os checksums.
// Assim o jogador já nasce no quarto, sem a conversa com o Prof. Carvalho.
const SECTION_SIZE = 4096;
const SECTION_DATA_SIZES = { 0: 3884, 4: 3848, 13: 2000 };

function encodeName(name) {
  const out = new Array(8).fill(0xff);
  const clean = String(name || "Player").replace(/[^A-Za-z0-9 ]/g, "").slice(0, 7) || "Player";
  [...clean].forEach((ch, i) => {
    if (ch >= "A" && ch <= "Z") out[i] = 0xbb + (ch.charCodeAt(0) - 65);
    else if (ch >= "a" && ch <= "z") out[i] = 0xd5 + (ch.charCodeAt(0) - 97);
    else if (ch >= "0" && ch <= "9") out[i] = 0xa1 + (ch.charCodeAt(0) - 48);
    else out[i] = 0x00;
  });
  return out;
}

function sectionChecksum(buf, offset, sectionId) {
  const size = SECTION_DATA_SIZES[sectionId] || 3968;
  let total = 0;
  for (let i = 0; i < size; i += 4) total = (total + buf.readUInt32LE(offset + i)) >>> 0;
  return ((total >>> 16) + total) & 0xffff;
}

function patchSave(template, { username, gender, rivalName = "Gary" }) {
  const buf = Buffer.from(template);
  if (buf.length < 131072) throw new Error("Save-modelo inválido (esperado 128 KB).");
  let patched = 0;
  for (let slot = 0; slot < 2; slot++) {
    for (let i = 0; i < 14; i++) {
      const offset = slot * 57344 + i * SECTION_SIZE;
      const sectionId = buf.readUInt16LE(offset + 0xff4);
      const signature = buf.readUInt32LE(offset + 0xff8);
      if (signature !== 0x08012025) continue;
      if (sectionId === 0) {
        // Trainer info: nome (0x00, 8 bytes) + gênero (0x08)
        Buffer.from(encodeName(username)).copy(buf, offset);
        buf[offset + 0x08] = gender === "menina" ? 1 : 0;
        patched++;
      }
      if (sectionId === 4) {
        // Rival info: nome do rival em 0x0BCC (8 bytes)
        Buffer.from(encodeName(rivalName)).copy(buf, offset + 0x0bcc);
        patched++;
      }
      buf.writeUInt16LE(sectionChecksum(buf, offset, sectionId), offset + 0xff6);
    }
  }
  if (!patched) throw new Error("Save-modelo não reconhecido como FireRed/LeafGreen.");
  return buf;
}

module.exports = { patchSave, encodeName };
