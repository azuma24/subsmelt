/** The two-byte characters of an encoding: GB2312 holds Simplified Chinese, Big5 Traditional. */
function charactersOf(encoding: string, [firstLead, lastLead]: number[], firstTrail: number): Set<string> {
  const decoder = new TextDecoder(encoding);
  const characters = new Set<string>();
  for (let lead = firstLead; lead <= lastLead; lead++)
    for (let trail = firstTrail; trail <= 0xfe; trail++) characters.add(decoder.decode(Uint8Array.of(lead, trail)));
  return characters;
}
const simplified = charactersOf("gbk", [0xb0, 0xf7], 0xa1);
const traditional = charactersOf("big5", [0xa4, 0xf9], 0x40);

/** The script a Chinese text is written in, or "zh" when every character belongs to both. */
export function chineseScript(text: string): "zh" | "zh-CN" | "zh-TW" {
  let balance = 0;
  for (const character of text) balance += Number(traditional.has(character)) - Number(simplified.has(character));
  return balance < 0 ? "zh-CN" : balance > 0 ? "zh-TW" : "zh";
}
