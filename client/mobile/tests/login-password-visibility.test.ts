import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import ts from "typescript"

function mount({ unavailable = false, connectionFailed = false } = {}) {
  let visible = false
  const refs: unknown[] = []
  let refIndex = 0
  const dependencies: Record<string, unknown> = {
    react: {
      useState: () => [visible, (update: (value: boolean) => boolean) => { visible = update(visible) }],
      useRef: (current: unknown) => refs[refIndex++] ??= { current },
      useEffect() {},
    },
    "react/jsx-runtime": { jsx: (type: unknown, props: unknown) => ({ type, props }), jsxs: (type: unknown, props: unknown) => ({ type, props }) },
    "react-native": { Alert: {}, Linking: {}, Pressable: "Pressable", View: "View", StyleSheet: { create: (styles: unknown) => styles } },
    "@/components/icons/app-icon": { AppIcon: "Icon" },
    "@/components/icons/icon-metrics": { iconSizes: { small: 16 } },
    "@/components/mi-sans-text": { Text: "Text" },
    "@/native/digit-input": { attachDigitFilter() {}, syncPasswordMask() {} },
    "@/features/auth/login-method-tabs": { LoginMethodTabs: "Tabs" },
    "@/xgui": { XGUIInput: "Input", XGUIButton: "Button", XGUIInformationBar: "Info", useXGUITheme: () => ({ colors: {} }) },
  }
  const module = { exports: {} as any }
  runInNewContext(ts.transpileModule(readFileSync(new URL("../src/features/auth/login-form-fields.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    module, exports: module.exports,
    require(name: string) {
      if (name.startsWith("@hugeicons/")) return { default: name }
      if (!(name in dependencies)) throw Error(name)
      return dependencies[name]
    },
  })
  return () => {
    refIndex = 0
    const tree = module.exports.LoginFormFields({
      account: "user@example.test", password: "fixture-password", emailCode: "",
      activeLoginMethod: "password", passwordLoginEnabled: true, emailCodeLoginEnabled: true,
      areInputsUnavailable: unavailable, isFormUnavailable: unavailable || connectionFailed,
      connectionFailed,
    })
    const tabs = tree.props.children.props.children
    return tabs.props.passwordContent.props.children[0].props.children[1].props
  }
}

test("密码眼睛切换明文与遮罩，保留输入内容和输入框引用", () => {
  const render = mount()
  const initial = render()
  assert.equal(initial.secureTextEntry, true)
  initial.trailing.props.onPress()
  const shown = render()
  assert.equal(shown.secureTextEntry, false)
  assert.equal(shown.value, initial.value)
  assert.equal(shown.ref, initial.ref)
  shown.trailing.props.onPress()
  assert.equal(render().secureTextEntry, true)
})

test("服务器连接失败时仍可查看本地密码，登录处理中才禁用切换", () => {
  const render = mount({ connectionFailed: true })
  const input = render()
  assert.equal(input.disabled, false)
  assert.equal(input.trailing.props.disabled, false)
  input.trailing.props.onPress()
  assert.equal(render().secureTextEntry, false)
  assert.equal(mount({ unavailable: true })().trailing.props.disabled, true)
})
