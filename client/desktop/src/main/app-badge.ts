const digits: Record<string, string[]> = {
  "0": ["111", "101", "101", "101", "111"], "1": ["010", "110", "010", "010", "111"],
  "2": ["111", "001", "111", "100", "111"], "3": ["111", "001", "111", "001", "111"],
  "4": ["101", "101", "111", "001", "001"], "5": ["111", "100", "111", "001", "111"],
  "6": ["111", "100", "111", "101", "111"], "7": ["111", "001", "010", "010", "010"],
  "8": ["111", "101", "111", "101", "111"], "9": ["111", "101", "111", "001", "111"],
  "+": ["000", "010", "111", "010", "000"],
}

/** Windows taskbar overlays accept native bitmaps, not SVG data URLs. */
export function numericBadgeBitmap(count: number): Uint8Array {
  const pixels = new Uint8Array(16 * 16 * 4)
  function pixel(x: number, y: number, white = false) {
    const offset = (y * 16 + x) * 4
    pixels.set(white ? [255, 255, 255, 255] : [48, 48, 220, 255], offset)
  }
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
    if ((x - 7.5) ** 2 + (y - 7.5) ** 2 <= 60) pixel(x, y)
  }
  const text = count > 99 ? "99+" : String(count)
  const left = Math.floor((16 - (text.length * 4 - 1)) / 2)
  for (let n = 0; n < text.length; n++) for (let y = 0; y < 5; y++) for (let x = 0; x < 3; x++) {
    if (digits[text[n]]?.[y][x] === "1") pixel(left + n * 4 + x, 5 + y, true)
  }
  return pixels
}

export function createApplicationBadge(options: {
  platform: string
  setCount(count: number): unknown
  setDockLabel(label: string): void
  setOverlay(bitmap: Uint8Array | null, description: string): void
}) {
  let owner: string | undefined
  function clear() {
    owner = undefined
    if (options.platform === "win32") options.setOverlay(null, "")
    else if (options.platform === "darwin") options.setDockLabel("")
    else options.setCount(0)
  }
  return {
    update(target: string, count: number, isActive: boolean) {
      if (!Number.isSafeInteger(count) || count < 0 || !target) return
      if (count === 0) { if (owner === target || isActive) clear(); return }
      if (!isActive) return
      owner = target
      if (options.platform === "win32") options.setOverlay(numericBadgeBitmap(count), `${count} 条未读消息`)
      else if (options.platform === "darwin") options.setDockLabel(count > 99 ? "99+" : String(count))
      else options.setCount(count)
    },
    clear,
  }
}
