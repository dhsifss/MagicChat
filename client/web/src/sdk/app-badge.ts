type BadgingNavigator = {
  setAppBadge?: (count: number) => Promise<void>
  clearAppBadge?: () => Promise<void>
}

export async function setAppBadgeCount(count: number): Promise<boolean> {
  const system = navigator as BadgingNavigator
  if (count === 0 && system.clearAppBadge) await system.clearAppBadge()
  else if (system.setAppBadge) await system.setAppBadge(count)
  else return false
  return true
}
