import AVFAudio
import CallKit
import ExpoModulesCore
import livekit_react_native_webrtc

extension CallBridge {
  static let shared = CallBridge(
    audioDidActivate: { LKRTCAudioSession.sharedInstance().audioSessionDidActivate($0) },
    audioDidDeactivate: { LKRTCAudioSession.sharedInstance().audioSessionDidDeactivate($0) })
}

public final class RTCSystemModule: Module {
  private var bridge: CallBridge?
  public func definition() -> ModuleDefinition {
    Name("MagicChatRTCSystem")
    Events("onCallAction", "onVoIPToken")
    OnCreate {
      DispatchQueue.main.async {
        let bridge = CallBridge.shared
        bridge.emit = { [weak self] value in self?.sendEvent("onCallAction", value) }
        self.bridge = bridge
        VoIPRegistry.shared.emit = { [weak self] token in
          self?.sendEvent("onVoIPToken", ["token": token])
        }
      }
    }
    AsyncFunction("syncAsync") {
      (
        scope: String, id: String, name: String, phase: String, video: Bool, expires: Double,
        callUUID: String,
        promise: Promise
      ) in
      DispatchQueue.main.async {
        guard let bridge = self.bridge else {
          promise.resolve(false)
          return
        }
        bridge.sync(
          scope: scope, id: id, name: name, phase: phase, video: video, expires: expires,
          callUUID: callUUID,
          done: { promise.resolve($0) })
      }
    }
    AsyncFunction("clearAsync") { (scope: String) in
      DispatchQueue.main.async {
        if self.bridge?.scope == scope { self.bridge?.clear() }
        if UserDefaults.standard.dictionary(forKey: "rtc_system_action")?["scope"] as? String
          == scope
        {
          UserDefaults.standard.removeObject(forKey: "rtc_system_action")
        }
      }
    }
    AsyncFunction("clearGrantAsync") { (grant: String) in
      DispatchQueue.main.async {
        if self.bridge?.pushGrant == grant { self.bridge?.clear() }
        if UserDefaults.standard.dictionary(forKey: "rtc_system_action")?["grantId"] as? String
          == grant
        {
          UserDefaults.standard.removeObject(forKey: "rtc_system_action")
        }
      }
    }
    AsyncFunction("endCallAsync") { (uuid: String) in
      DispatchQueue.main.async {
        if self.bridge?.callID?.uuidString.lowercased() == uuid.lowercased() {
          self.bridge?.clear()
        }
      }
    }
    AsyncFunction("getVoIPTokenAsync") { (promise: Promise) in
      DispatchQueue.main.async {
        VoIPRegistry.shared.enable()
        promise.resolve(VoIPRegistry.shared.token)
      }
    }
    AsyncFunction("disableVoIPAsync") { DispatchQueue.main.async { VoIPRegistry.shared.disable() } }
    AsyncFunction("getPendingActionAsync") {
      UserDefaults.standard.dictionary(forKey: "rtc_system_action")
    }
    AsyncFunction("consumeActionAsync") { (id: String) in
      if UserDefaults.standard.dictionary(forKey: "rtc_system_action")?["eventId"] as? String == id
      {
        UserDefaults.standard.removeObject(forKey: "rtc_system_action")
      }
    }
    OnDestroy {
      DispatchQueue.main.async {
        self.bridge?.emit = nil
        VoIPRegistry.shared.emit = nil
        self.bridge = nil
      }
    }
  }
}
