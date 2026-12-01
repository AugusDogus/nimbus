/** Code page 437's characters for bytes 0x80 to 0xFF; the bytes below are ASCII. */
const HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";

/** Bytes in code page 437, the DOS character set .nfo files draw their art in. */
export function decodeCp437(bytes: Uint8Array) {
  const chars: string[] = [];
  for (const byte of bytes)
    chars.push(byte < 0x80 ? String.fromCharCode(byte) : HIGH[byte - 0x80]);
  return chars.join("");
}
