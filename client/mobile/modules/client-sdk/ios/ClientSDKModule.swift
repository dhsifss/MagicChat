import ExpoModulesCore
import Foundation
import CryptoKit

@_silgen_name("dbsdk_open") private func coreOpen(_ path: UnsafePointer<CChar>) -> Int64
@_silgen_name("dbsdk_dispatch") private func coreDispatch(_ id: Int64, _ frame: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>?
@_silgen_name("dbsdk_free") private func coreFree(_ ptr: UnsafeMutablePointer<CChar>)
@_silgen_name("dbsdk_close") private func coreClose(_ id: Int64)

// One serial background executor owns WASM. Only operation frames cross JS;
// native credentials remain with the application's single authenticated host.
public final class ClientSDKModule: Module {
  private let queue = DispatchQueue(label: "cloud.baizhi.sdk.integrations", qos: .userInitiated)
  private var handles: [String:Int64] = [:]
  public func definition() -> ModuleDefinition {
    Name("MagicChatClientSDK")
    Events("onFrame")
    AsyncFunction("openAsync") { (scope: String, promise: Promise) in
      self.queue.async {
        do {
          let directory = try FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true).appendingPathComponent("integration-core")
          try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
          let key = SHA256.hash(data: Data(scope.utf8)).map { String(format: "%02x", $0) }.joined()
          let handle = directory.appendingPathComponent(key + ".db").path.withCString { coreOpen($0) }
          guard handle != 0, self.handles[scope] == nil else {
            if handle != 0 { coreClose(handle) }
            promise.reject("sdk_open_failed", "Cannot open account core")
            return
          }
          self.handles[scope] = handle
          promise.resolve(nil)
        } catch { promise.reject("sdk_open_failed", "Cannot open account core") }
      }
    }
    AsyncFunction("postAsync") { (scope: String, raw: String) in
      self.queue.async { self.pump(scope, raw) }
    }
    AsyncFunction("closeAsync") { (scope: String, promise: Promise) in
      self.queue.async {
        if let handle = self.handles.removeValue(forKey: scope) { coreClose(handle) }
        promise.resolve(nil)
      }
    }
    OnDestroy {
      self.queue.async {
        for handle in self.handles.values { coreClose(handle) }
        self.handles.removeAll()
      }
    }
  }
  private func pump(_ scope: String, _ raw: String) {
    guard let handle = handles[scope], let output = raw.withCString({ coreDispatch(handle, $0) }) else { return }
    let data = Data(String(cString: output).utf8)
    coreFree(output)
    guard let frames = try? JSONSerialization.jsonObject(with: data) as? [[String:Any]] else { return }
    for frame in frames {
      if frame["t"] as? String == "io", frame["op"] as? String == "uuid", let id = frame["id"] as? Int {
        pump(scope, "{\"t\":\"done\",\"id\":\(id),\"value\":\"\(UUID().uuidString.lowercased())\"}")
      } else if frame["t"] as? String == "io", frame["op"] as? String == "delay",
        let ms = frame["args"] as? Double, let id = frame["id"] as? Int {
        queue.asyncAfter(deadline: .now() + ms / 1000) { [weak self] in
          self?.pump(scope, "{\"t\":\"done\",\"id\":\(id),\"value\":null}")
        }
      } else if let encoded = try? JSONSerialization.data(withJSONObject: frame), let text = String(data: encoded, encoding: .utf8) {
        sendEvent("onFrame", ["scope":scope, "frame":text])
      }
    }
  }
}
