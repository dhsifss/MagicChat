import { app, BrowserWindow } from "electron"
import { createServer } from "node:http"
import assert from "node:assert/strict"
import path from "node:path"
import { readFile } from "node:fs/promises"
app.setPath("userData", process.env.DOCUMENT_WORKSPACE_TEST_DATA)
app
  .whenReady()
  .then(async () => {
    const { DocumentWorkspace } = await import(process.env.DOCUMENT_WORKSPACE_TEST_BUNDLE)
    const rendererBundle = await readFile(process.env.DOCUMENT_WORKSPACE_TEST_RENDERER)
    const requests = []
    let workspaceStatus = 200
    const externalRequests = []
    const external = createServer((req, res) => {
      externalRequests.push({
        path: req.url,
        authorization: req.headers.authorization,
        cookie: req.headers.cookie,
      })
      res.setHeader("Content-Type", "text/html")
      res.end("<!doctype html><p>External editor</p>")
    }).listen(0, "127.0.0.1")
    await new Promise((resolve) => external.once("listening", resolve))
    const externalOrigin = `http://127.0.0.1:${external.address().port}`
    const server = createServer((req, res) => {
      requests.push({ path: req.url, authorization: req.headers.authorization })
      if (req.url === "/renderer-test.js") {
        res.setHeader("Content-Type", "application/javascript; charset=utf-8")
        res.end(rendererBundle)
        return
      }
      if (req.url === "/renderer-test") {
        res.setHeader("Content-Type", "text/html")
        res.end(
          '<!doctype html><meta charset="utf-8"><div id="root" style="display:flex;width:900px;height:600px"></div><script>addEventListener("error",e=>console.error(e.error?.stack))</script><script src="/renderer-test.js"></script>',
        )
        return
      }
      if (req.url.startsWith("/api/client/auth/document-session")) {
        res.writeHead(303, {
          Location: new URL(req.url, "http://localhost").searchParams.get("path") || "/documents",
          "Set-Cookie": "user_session=workspace; HttpOnly; Path=/",
        })
        res.end()
        return
      }
      if (req.url === "/api/client/me") {
        res.setHeader("Content-Type", "application/json")
        res.end(JSON.stringify({ success: true }))
        return
      }
      if (/^\/api\/client\/documents\/[0-9a-f-]+\/download$/.test(req.url)) {
        res.setHeader("Content-Disposition", 'attachment; filename="document.docx"')
        res.end("document bytes")
        return
      }
      if (req.url.startsWith("/documents") && workspaceStatus >= 400) {
        res.writeHead(workspaceStatus, { "Content-Type": "text/html" })
        res.end("")
        return
      }
      res.setHeader("Content-Type", "text/html")
      if (req.url === "/studio/") {
        res.end(
          '<!doctype html><iframe src="/9/web-apps/apps/documenteditor/main/index.html"></iframe>',
        )
      } else if (req.url.startsWith("/9/web-apps/")) {
        res.end(
          "<!doctype html><script>window.Common={UI:{Themes:{api:{},setTheme(id){window.officeTheme=id}}}}</script>Office",
        )
      } else {
        res.end(
          '<!doctype html><title>Documents</title><p>Document workspace</p><iframe src="/studio/"></iframe><iframe src="/9/web-apps/apps/documenteditor/main/index.html?untrusted=1"></iframe>',
        )
      }
    }).listen(0, "127.0.0.1")
    await new Promise((resolve) => server.once("listening", resolve))
    const serverUrl = `http://127.0.0.1:${server.address().port}`
    const parent = new BrowserWindow({
      show: false,
      width: 1000,
      height: 700,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    })
    parent.webContents.on("console-message", (details) => {
      if (details.level >= 2 || details.level === "error")
        console.error("Renderer:", details.message)
    })
    await parent.loadURL("data:text/html,<p>Main client</p>")
    const workspace = new DocumentWorkspace(
      () => parent,
      process.env.DOCUMENT_WORKSPACE_TEST_PRELOAD,
      async () => "light",
    )
    const credentials = {
      targetId: "a",
      serverUrl,
      userId: "one",
      token: async () => "account-a-token",
    }
    try {
      const before = BrowserWindow.getAllWindows().length
      await workspace.open(credentials, { bounds: { x: 56, y: 40, width: 944, height: 660 } })
      assert.equal(BrowserWindow.getAllWindows().length, before)
      assert.equal(parent.contentView.children.length, 1)
      const view = parent.contentView.children[0]
      assert.equal(view.webContents.getURL(), serverUrl + "/documents")
      await workspace.syncTheme()
      assert.equal(
        await view.webContents.executeJavaScript("document.documentElement.style.colorScheme"),
        "light",
      )
      const officeFrame = view.webContents.mainFrame.framesInSubtree.find((frame) =>
        frame.url.endsWith("/documenteditor/main/index.html"),
      )
      assert.ok(officeFrame)
      assert.equal(await officeFrame.executeJavaScript("window.officeTheme"), "theme-white")
      const unrelatedFrame = view.webContents.mainFrame.framesInSubtree.find((frame) =>
        frame.url.endsWith("?untrusted=1"),
      )
      assert.equal(
        await unrelatedFrame.executeJavaScript("typeof window.officeTheme === 'undefined'"),
        true,
      )
      await view.webContents.executeJavaScript(
        "window.editorMarker = 'unsaved input'; window.themeEvents = []; window.addEventListener('storage', event => window.themeEvents.push(event.newValue))",
      )
      const loadCount = requests.length
      await workspace.syncTheme("dark")
      assert.equal(await officeFrame.executeJavaScript("window.officeTheme"), "theme-night")
      assert.deepEqual(
        await view.webContents.executeJavaScript(
          "({theme:localStorage.getItem('theme'), scheme:document.documentElement.style.colorScheme, marker:window.editorMarker, events:window.themeEvents})",
        ),
        {
          theme: "dark",
          scheme: "dark",
          marker: "unsaved input",
          events: ["dark"],
        },
      )
      await workspace.syncTheme("light")
      assert.equal(await officeFrame.executeJavaScript("window.officeTheme"), "theme-white")
      assert.equal(
        await view.webContents.executeJavaScript("document.documentElement.className"),
        "light",
      )
      assert.equal(requests.length, loadCount, "theme changes must not reload the document")
      await parent.webContents.executeJavaScript(`
        const area = document.createElement('div');
        area.id = 'workspace';
        area.style.cssText = 'position:absolute;left:56px;top:40px;width:400px;height:300px';
        document.body.append(area);
      `)
      for (const zoom of [0.8, 0.9, 1, 1.15, 1.3]) {
        parent.webContents.setZoomFactor(zoom)
        const bounds = await parent.webContents.executeJavaScript(`
          (() => { const r = document.getElementById('workspace').getBoundingClientRect();
          return { x:r.x, y:r.y, width:r.width, height:r.height } })()
        `)
        workspace.layout("a", bounds)
        assert.deepEqual(
          view.getBounds(),
          {
            x: Math.round(bounds.x * zoom),
            y: Math.round(bounds.y * zoom),
            width: Math.round(bounds.width * zoom),
            height: Math.round(bounds.height * zoom),
          },
          `workspace bounds at zoom ${zoom}`,
        )
        assert.equal(
          await view.webContents.executeJavaScript("window.editorMarker"),
          "unsaved input",
        )
      }
      parent.webContents.setZoomFactor(1)
      await view.webContents.executeJavaScript(`fetch('/api/client/me').then(r=>r.json())`)
      assert.equal(
        requests.find((r) => r.path === "/api/client/me").authorization,
        "Bearer account-a-token",
      )
      const downloadPath = "/api/client/documents/12345678-1234-1234-1234-123456789abc/download"
      const downloaded = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("trusted download did not start")), 5000)
        view.webContents.session.once("will-download", (event) => {
          event.preventDefault()
          clearTimeout(timeout)
          resolve(true)
        })
      })
      await view.webContents.executeJavaScript(
        `(() => { const a=document.createElement('a');a.href=${JSON.stringify(downloadPath)};a.download='';document.body.append(a);a.click();a.remove();return true })()`,
      )
      await downloaded
      assert.equal(
        requests.find((request) => request.path === downloadPath)?.authorization,
        "Bearer account-a-token",
      )
      await view.webContents.executeJavaScript(
        `new Promise(resolve => {const frame=document.createElement('iframe');frame.onload=()=>resolve(true);frame.src=${JSON.stringify(externalOrigin)};document.body.appendChild(frame)})`,
      )
      const hostileFrame = view.webContents.mainFrame.framesInSubtree.find((frame) =>
        frame.url.startsWith(externalOrigin),
      )
      assert.ok(hostileFrame)
      assert.equal(
        await hostileFrame.executeJavaScript(
          `fetch(${JSON.stringify(serverUrl + "/api/client/attack")}, {method:'POST',mode:'no-cors',credentials:'include',headers:{'Content-Type':'text/plain'},body:'mutation'}).then(()=>false,()=>true)`,
        ),
        true,
      )
      assert.equal(
        requests.some((request) => request.path === "/api/client/attack"),
        false,
        "external mutations must never reach the authenticated API",
      )
      assert.ok(externalRequests.length > 0)
      assert.equal(
        externalRequests.some((request) => request.authorization || request.cookie),
        false,
        "external requests must not receive app credentials or cookies",
      )
      workspace.layout("a", null)
      assert.equal(parent.contentView.children.length, 0)
      await parent.loadURL(serverUrl + "/renderer-test")
      const waitForRenderer = (expression) =>
        parent.webContents.executeJavaScript(`
        new Promise((resolve,reject) => {
          const deadline=Date.now()+5000;
          const check=()=>{
            if (${expression}) return resolve(true);
            if(Date.now()>deadline) return reject(new Error('Renderer state timeout: ' + ${JSON.stringify(expression)} + JSON.stringify(window.workspaceOperations)));
            setTimeout(check,10);
          };check();
        })
      `)
      await waitForRenderer("window.workspaceOperations?.some(op=>op.method==='open')")
      await parent.webContents.executeJavaScript(`
        window.workspaceOperations.length=0;
        const noise=document.createElement('div');noise.id='unrelated-updates';
        for(let i=0;i<100;i++){const node=document.createElement('span');node.className='message-status';node.textContent=String(i);noise.append(node)}
        document.body.append(noise);
        new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      `)
      assert.equal(
        await parent.webContents.executeJavaScript("window.workspaceOperations.length"),
        0,
        "unrelated DOM mutations must not resend identical native bounds",
      )
      await parent.webContents.executeJavaScript("document.getElementById('unrelated-updates').remove()")
      for (const overlay of [
        '<section role="dialog" aria-label="通话"></section>',
        "<button data-native-view-overlay>返回通话</button>",
        '<section role="alert" data-native-view-overlay>会议邀请</section>',
      ]) {
        await parent.webContents.executeJavaScript(`
          window.workspaceOperations.length=0;
          document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(overlay)});
        `)
        await waitForRenderer(
          "window.workspaceOperations.some(op=>op.method==='layout' && op.bounds===null)",
        )
        await parent.webContents.executeJavaScript(`
          window.workspaceOperations.length=0;
          document.body.lastElementChild.remove();
        `)
        await waitForRenderer(
          "window.workspaceOperations.some(op=>op.method==='layout' && op.bounds!==null)",
        )
      }
      await parent.webContents.executeJavaScript(`
        document.body.insertAdjacentHTML('beforeend','<section role="dialog" data-state="open">Settings</section>');
      `)
      await waitForRenderer("window.workspaceOperations.at(-1)?.bounds===null")
      await parent.webContents.executeJavaScript(`
        document.body.lastElementChild.setAttribute('data-state','closed');
      `)
      await waitForRenderer("window.workspaceOperations.at(-1)?.bounds!==null")
      await parent.webContents.executeJavaScript("document.body.lastElementChild.remove()")
      await workspace.open(credentials, { bounds: { x: 56, y: 40, width: 944, height: 660 } })
      assert.equal(parent.contentView.children[0], view)
      assert.equal(requests.filter((r) => r.path === "/documents").length, 1)
      workspace.layout("a", { x: 56, y: 40, width: 10000, height: 10000 })
      assert.ok(view.getBounds().width <= parent.getContentBounds().width - 56)
      assert.throws(() => workspace.layout("a", { x: NaN, y: 0, width: 50, height: 50 }))
      const documentId = "12345678-1234-1234-1234-123456789abc"
      for (const documentType of [
        "document",
        "markdown",
        "spreadsheet",
        "presentation",
        "pdf",
        "diagram",
      ]) {
        await workspace.open(credentials, {
          documentId,
          documentType,
          bounds: { x: 56, y: 40, width: 944, height: 660 },
        })
        assert.equal(parent.contentView.children[0], view)
        assert.equal(
          view.webContents.getURL(),
          `${serverUrl}/documents/${documentType}/${documentId}`,
        )
        assert.equal(BrowserWindow.getAllWindows().length, before)
      }
      await workspace.open(credentials, { bounds: { x: 56, y: 40, width: 944, height: 660 } })
      assert.equal(view.webContents.getURL(), `${serverUrl}/documents`)
      const previousContents = view.webContents
      await workspace.open(
        { ...credentials, targetId: "b", userId: "two", token: async () => "account-b-token" },
        { bounds: { x: 56, y: 40, width: 944, height: 660 } },
      )
      assert.equal(previousContents.isDestroyed(), true)
      assert.notEqual(parent.contentView.children[0], view)
      workspace.closeAll()
      assert.equal(parent.contentView.children.length, 0)
      const bounds = { x: 56, y: 40, width: 944, height: 660 }
      for (const status of [404, 503]) {
        workspaceStatus = status
        await assert.rejects(workspace.open(credentials, { bounds }), /HTTP|ERR_HTTP/)
        assert.equal(parent.contentView.children.length, 0, "an HTTP error must not cover the retry UI")
        workspaceStatus = 200
        await workspace.open(credentials, { bounds })
        const recovered = parent.contentView.children[0]
        assert.equal(
          await recovered.webContents.executeJavaScript("document.body.innerText.includes('Document workspace')"),
          true,
          "retry must load the recovered workspace rather than reuse an empty page",
        )
        workspaceStatus = status
        const recoveredContents = recovered.webContents
        const destroyed = new Promise((resolve) => recoveredContents.once("destroyed", resolve))
        await assert.rejects(
          workspace.open(credentials, { bounds, documentId, documentType: "markdown" }),
          /HTTP|ERR_HTTP/,
        )
        await destroyed
        assert.equal(recoveredContents.isDestroyed(), true)
        assert.equal(parent.contentView.children.length, 0)
        workspaceStatus = 200
        await workspace.open(credentials, { bounds, documentId, documentType: "markdown" })
        assert.equal(parent.contentView.children[0].webContents.getURL(), `${serverUrl}/documents/markdown/${documentId}`)
        workspace.closeAll()
      }
      console.log(
        "PASS: document workspace stays in the main window, retains its view across navigation, clamps bounds, authenticates only account APIs and isolates account changes",
      )
    } catch (error) {
      console.error(error)
      process.exitCode = 1
    } finally {
      workspace.closeAll()
      parent.destroy()
      server.close()
      external.close()
      app.exit(process.exitCode || 0)
    }
  })
  .catch((error) => {
    console.error(error)
    app.exit(1)
  })
