import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from "react"
import { BackHandler, StyleSheet, View } from "react-native"
import { nativeModalPresentation } from "./xgui-native-modal-state"

type OverlayEntry = {
  id: number
  content: ReactNode
  priority: number
  modal?: boolean
  onRequestClose?: () => void
}
type OverlayContextValue = {
  remove: (id: number) => void
  upsert: (entry: OverlayEntry) => void
}

const OverlayContext = createContext<OverlayContextValue | null>(null)
let nextOverlayId = 0

export function XGUIOverlayHost({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<OverlayEntry[]>([])
  const upsert = useCallback((entry: OverlayEntry) => {
    setEntries((current) => {
      const index = current.findIndex((item) => item.id === entry.id)
      if (index < 0) return [...current, entry]
      const updated = [...current]
      updated[index] = entry
      return updated
    })
  }, [])
  const remove = useCallback((id: number) => {
    setEntries((current) => current.filter((item) => item.id !== id))
  }, [])
  const value = useMemo(() => ({ remove, upsert }), [remove, upsert])
  const sortedEntries = useMemo(
    () => [...entries].sort((a, b) => a.priority - b.priority),
    [entries]
  )
  // Isolate lower layers at the actual root, including menus outside the
  // navigation subtree. Updating an entry keeps its keyed content mounted.
  const modalIndex = sortedEntries.reduce((top, entry, index) => entry.modal ? index : top, -1)
  // Back must follow the same stacking order as touch and accessibility, even
  // when a background sheet updates its callback after the call appears.
  useLayoutEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      for (let index = sortedEntries.length - 1; index >= 0; index--) {
        const entry = sortedEntries[index]
        if (entry.onRequestClose) {
          entry.onRequestClose()
          return true
        }
        if (entry.modal) return true
      }
      return false
    })
    return () => subscription.remove()
  }, [sortedEntries])

  return (
    <OverlayContext.Provider value={value}>
      <View style={styles.root}>
        <View style={styles.root} pointerEvents={modalIndex < 0 ? "auto" : "none"}
          accessibilityElementsHidden={modalIndex >= 0}
          importantForAccessibility={modalIndex >= 0 ? "no-hide-descendants" : "auto"}>
          {children}
        </View>
        {sortedEntries.map((entry, index) => (
          <View key={entry.id} pointerEvents={index < modalIndex ? "none" : "box-none"}
            accessibilityViewIsModal={entry.modal}
            accessibilityElementsHidden={index < modalIndex}
            importantForAccessibility={index < modalIndex ? "no-hide-descendants" : "auto"}
            style={[StyleSheet.absoluteFill, { zIndex: index + 1 }]}>
            {entry.content}
          </View>
        ))}
      </View>
    </OverlayContext.Provider>
  )
}

export function XGUIOverlay({
  children, priority = 0, modal = false, onRequestClose,
}: {
  children: ReactNode
  priority?: number
  modal?: boolean
  onRequestClose?: () => void
}) {
  const context = useContext(OverlayContext)
  if (!context) throw new Error("XGUIOverlay must be used within XGUIOverlayHost")
  const [id] = useState(() => ++nextOverlayId)

  useLayoutEffect(() => {
    if (modal) return nativeModalPresentation.suspend()
  }, [modal])

  useLayoutEffect(() => {
    context.upsert({ content: children, id, priority, modal, onRequestClose })
  }, [children, context, id, priority, modal, onRequestClose])
  useLayoutEffect(() => () => context.remove(id), [context, id])

  return null
}

const styles = StyleSheet.create({ root: { flex: 1 } })
