import assert from "node:assert/strict"
import test from "node:test"
import { createDocumentWorkspaceSource } from "@/data/documents/workspace-source"
import { installTestAccountRuntime } from "./auth-runtime-test-helper.ts"

const target = { id: "server-a", url: "https://chat.example", userId: "user-a" }
const documentId = "12345678-1234-1234-1234-123456789abc"
test("document navigation uses the immutable authenticated target and keeps credentials out of the URL", async (context) => {
  installTestAccountRuntime(target)
  context.mock.method(globalThis,"fetch",async (url:string,init:RequestInit)=>{
    assert.equal(url,"https://chat.example/api/client/documents/capabilities")
    assert.equal(new Headers(init.headers).get("Authorization"),"Bearer test-session-token")
    return new Response(JSON.stringify({success:true,data:{editor_url:"https://docs.example"}}),{status:200,headers:{"Content-Type":"application/json"}})
  })
  const source=await createDocumentWorkspaceSource(target,{documentId,documentType:"spreadsheet"})
  const url=new URL(source.uri)
  assert.equal(url.origin,target.url)
  assert.equal(url.searchParams.get("path"),`/documents/spreadsheet/${documentId}`)
  assert.equal(source.editorOrigin,"https://docs.example")
  assert.equal(source.headers.Authorization,"Bearer test-session-token")
  assert.equal(source.uri.includes("test-session-token"),false)
})
test("a switched account cannot supply another account's document credential", async () => {
  installTestAccountRuntime({...target,userId:"user-b"})
  await assert.rejects(createDocumentWorkspaceSource(target),/请求目标不是当前账号/)
})
