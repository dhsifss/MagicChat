import AVFAudio
import AVKit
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
  private var pictureInPictureScope = ""
  private var pictureInPictureActive = false
  private var pictureInPictureObserver: NSObjectProtocol?
  public func definition() -> ModuleDefinition {
    Name("MagicChatRTCSystem")
    Events("onCallAction", "onVoIPToken", "onPictureInPicture")
    AsyncFunction("configurePictureInPictureAsync") { (scope: String, enabled: Bool) -> Bool in
      if enabled { self.pictureInPictureScope = scope }
      else if self.pictureInPictureScope == scope {
        self.pictureInPictureActive = false
        self.sendEvent("onPictureInPicture", ["scope": scope, "active": false, "restore": false])
        self.pictureInPictureScope = ""
      }
      return AVPictureInPictureController.isPictureInPictureSupported()
    }.runOnQueue(.main)
    AsyncFunction("isPictureInPictureAsync") { self.pictureInPictureActive }.runOnQueue(.main)
    AsyncFunction("isPictureInPictureSupportedAsync") { AVPictureInPictureController.isPictureInPictureSupported() }
    OnCreate {
      DispatchQueue.main.async {
        self.pictureInPictureObserver = NotificationCenter.default.addObserver(
          forName: NSNotification.Name("MagicChatPictureInPictureChanged"), object: nil, queue: .main
        ) { [weak self] notification in
          guard let self, !self.pictureInPictureScope.isEmpty,
                let active = notification.userInfo?["active"] as? Bool else { return }
          self.pictureInPictureActive = active
          self.sendEvent("onPictureInPicture", [
            "scope": self.pictureInPictureScope, "active": active,
            "restore": notification.userInfo?["restore"] as? Bool ?? false,
          ])
        }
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
        if let observer = self.pictureInPictureObserver { NotificationCenter.default.removeObserver(observer) }
        self.pictureInPictureObserver = nil
        self.bridge?.emit = nil
        VoIPRegistry.shared.emit = nil
        self.bridge = nil
      }
    }
  }
}
