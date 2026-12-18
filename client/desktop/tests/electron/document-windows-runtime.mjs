import { app, BrowserWindow, dialog } from "electron"
import { createServer } from "node:http"
import assert from "node:assert/strict"
import { DocumentWorkspace } from "./workspace.mjs"
import { fetchOIDCBootstrap } from "./integrations.mjs"
app.setPath("userData", new URL("./profile", import.meta.url).pathname)
app.on("window-all-closed", () => {})
let server, main, workspace
void (async () => {
  try {
    await app.whenReady()
    console.log("Electron ready")
    const received = []
    let rejectBootstrap = false
    let transaction
    const authorize = "/oidc/authorize?redirect_uri="
    server = createServer(async (req, res) => {
      const url = new URL(req.url, "http://fixture")
      received.push({ path: url.pathname, headers: req.headers })
      if (url.pathname === "/studio/auth/login") {
        res.writeHead(303, { Location: authorize + encodeURIComponent(origin + "/studio/") })
        res.end()
        return
      }
      if (url.pathname === "/api/client/auth/oidc-bootstrap") {
        let body = ""
        for await (const chunk of req) body += chunk
        const valid =
          req.method === "POST" &&
          req.headers.authorization === "Bearer fixture-token" &&
          req.headers.origin === undefined &&
          req.headers["sec-fetch-site"] === undefined &&
          req.headers.cookie === undefined
        res.setHeader("Content-Type", "application/json")
        if (!valid || rejectBootstrap) {
          res.statusCode = 401
          res.end('{"error":"invalid_token"}')
          return
        }
        const input = JSON.parse(body)
        transaction = input.view_transaction
        res.end('{"code":"fixture-code"}')
        return
      }
      if (url.pathname === "/oidc/native-session") {
        let body = ""
        for await (const chunk of req) body += chunk
        const form = new URLSearchParams(body)
        if (form.get("code") !== "fixture-code" || form.get("view_transaction") !== transaction) {
          res.writeHead(400).end()
          return
        }
        res.writeHead(303, { Location: authorize + encodeURIComponent(origin + "/studio/") })
        res.end()
        return
      }
      if (url.pathname === "/oidc/authorize") {
        res.writeHead(303, {
          Location: "/studio/",
          "Set-Cookie": [
            "user_session=private-chat-cookie; Path=/",
            "doc_session=provider-cookie; Path=/",
          ],
        })
        res.end()
        return
      }
      res.setHeader("Content-Type", "text/html")
      res.end(
        url.pathname === "/studio/"
          ? req.headers.cookie?.includes("doc_session=provider-cookie")
            ? '<!doctype html><title>Document list</title><input id="search" value="retained search"><a id="existing" href="/studio/docs/existing">Open existing</a>'
            : '<!doctype html><script>location.replace("/studio/auth/login")</script>'
          : "<!doctype html><title>Document fixture</title><p>Document content</p><script>window.magicdocAppearance={set(value){window.appearance=value}}</script>",
      )
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    const origin = "http://127.0.0.1:" + server.address().port
    main = new BrowserWindow({ show: false, webPreferences: { sandbox: true } })
    await main.loadURL("data:text/html,<title>Chat</title><p>Chat stays here</p>")
    const chatURL = main.webContents.getURL()
    workspace = new DocumentWorkspace(
      () => main,
      new URL("./preload.cjs", import.meta.url).pathname,
    )
    const credentials = {
      targetId: "fixture",
      serverUrl: origin,
      userId: "alice",
      assertCurrent: async () => {},
      bootstrap: async (authorizeUrl, transaction) => {
        const response = await fetchOIDCBootstrap(origin, {
          headers: { Authorization: "Bearer fixture-token", "Content-Type": "application/json" },
          body: JSON.stringify({ authorize_url: authorizeUrl, view_transaction: transaction }),
        })
        if (!response.ok) throw new Error("fixture bootstrap rejected")
        return response.json()
      },
      workspace: async () => ({
        url: origin + "/studio/",
        origins: [origin],
        identity_origin: origin,
        integrations: ["docs"],
      }),
    }
    const bounds = { x: 0, y: 0, width: 900, height: 650 }
    const waitFor = async (condition, message) => {
      const deadline = Date.now() + 10000
      while (!condition()) {
        if (Date.now() > deadline) throw Error(message)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    // If bootstrap fails after the page initially loads, stop covering the
    // renderer with an empty native view; reopening must run the login again.
    rejectBootstrap = true
    await workspace.open(credentials, { bounds })
    await waitFor(() => main.contentView.children.length === 0, "failed login hid no view")
    workspace.layout(credentials.targetId, bounds)
    assert.equal(main.contentView.children.length, 0, "layout events must not cover the retry UI")
    rejectBootstrap = false
    await workspace.open(credentials, { bounds })
    assert.equal(BrowserWindow.getAllWindows().length, 1, "module list stays in main window")
    assert.equal(main.contentView.children.length, 1)
    const list = main.contentView.children[0].webContents
    await waitFor(() => list.getTitle() === "Document list", "native sign-in did not render list")
    assert.equal(list.getURL(), origin + "/studio/")
    await list.executeJavaScript('document.querySelector("#existing").click()', true)
    await waitFor(
      () =>
        BrowserWindow.getAllWindows().some(
          (w) => w.webContents.getURL() === origin + "/studio/docs/existing",
        ),
      "existing document did not open outside list",
    )
    assert.equal(list.getURL(), origin + "/studio/", "list navigation must not enter editor")
    assert.equal(
      await list.executeJavaScript('document.querySelector("#search").value'),
      "retained search",
    )
    await list.executeJavaScript(
      'window.open("/studio/docs/popup", "_blank", "noopener"); undefined',
      true,
    )
    await waitFor(
      () =>
        BrowserWindow.getAllWindows().some(
          (w) => w.webContents.getURL() === origin + "/studio/docs/popup",
        ),
      "provider popup did not open",
    )
    await list.executeJavaScript(
      'window.created = window.open("about:blank", "_blank"); setTimeout(() => { window.created.opener = null; window.created.location.href = "/studio/docs/created" }, 50); undefined',
      true,
    )
    await waitFor(
      () =>
        BrowserWindow.getAllWindows().some(
          (w) => w.webContents.getURL() === origin + "/studio/docs/created",
        ),
      "async creation popup did not navigate",
    )
    for (const resourceId of ["one", "two"]) {
      await workspace.open(credentials, { integrationId: "docs", resourceId, bounds })
      assert.equal(main.contentView.children.length, 1, "card must not replace embedded list")
      assert.equal(main.webContents.getURL(), chatURL, "chat route must stay unchanged")
      assert.equal(list.getURL(), origin + "/studio/")
    }
    assert.equal(BrowserWindow.getAllWindows().length, 6)
    await workspace.open(credentials, { integrationId: "docs", resourceId: "one", bounds })
    assert.equal(BrowserWindow.getAllWindows().length, 6, "same card reuses its window")
    const popup = BrowserWindow.getAllWindows().find(
      (w) => w.webContents.getURL() === origin + "/studio/docs/popup",
    )
    assert.equal(popup.webContents.getLastWebPreferences().nodeIntegration, false)
    assert.equal(popup.webContents.getLastWebPreferences().sandbox, true)
    assert.equal(await popup.webContents.executeJavaScript("typeof process"), "undefined")
    await workspace.syncTheme("dark")
    assert.equal(await popup.webContents.executeJavaScript("window.appearance"), "dark")
    const showMessage = dialog.showMessageBoxSync
    try {
      dialog.showMessageBoxSync = () => 0
      popup.close()
      assert.equal(popup.isDestroyed(), false, "cancel preserves the document")
    } finally {
      dialog.showMessageBoxSync = showMessage
    }
    const nativeAccess = await popup.webContents.executeJavaScript(
      'fetch("/api/client/info").then(() => "allowed", () => "blocked")',
    )
    assert.equal(nativeAccess, "blocked", "provider popup must not inherit native API access")
    const editorRequests = received.filter((r) => /^\/studio\/docs\//.test(r.path))
    assert.ok(editorRequests.length >= 5)
    assert.ok(
      editorRequests.every(
        (r) => !r.headers.authorization && !(r.headers.cookie || "").includes("user_session="),
      ),
    )
    assert.ok(
      editorRequests.some((r) => (r.headers.cookie || "").includes("doc_session=")),
      "provider session is retained",
    )
    assert.equal(received.filter((r) => r.path === "/api/client/auth/oidc-bootstrap").length, 2)
    workspace.layout(credentials.targetId, null)
    assert.equal(main.contentView.children.length, 0, "switching back to chat hides list")
    workspace.layout(credentials.targetId, bounds)
    assert.equal(
      main.contentView.children[0].webContents,
      list,
      "returning to documents retains list",
    )
    const documents = BrowserWindow.getAllWindows().filter((window) => window !== main)
    workspace.closeAll()
    assert.ok(documents.every((window) => window.isDestroyed()))
    assert.equal(main.isDestroyed(), false)
    console.log(
      "PASS real Electron: embedded list retained; existing, popup, async creation and cards use separate windows; credentials isolated; list can hide and restore; cleanup closes document windows",
    )
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  } finally {
    workspace?.closeAll()
    if (main && !main.isDestroyed()) main.destroy()
    server?.close()
    app.exit(process.exitCode || 0)
  }
})()
