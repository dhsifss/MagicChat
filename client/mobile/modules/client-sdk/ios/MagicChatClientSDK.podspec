Pod::Spec.new do |s|
 s.name = 'MagicChatClientSDK'
 s.version = '1.0.0'
 s.summary = 'Background Rust WASM client core'
 s.description = s.summary
 s.license = 'UNLICENSED'
 s.author = 'MagicChat'
 s.homepage = 'https://baizhi.cloud/'
 s.platforms = { :ios => '16.4' }
 s.swift_version = '5.9'
 s.source = { :path => '.' }
 s.static_framework = true
 s.dependency 'ExpoModulesCore'
 s.source_files = '*.swift'
 s.libraries = 'sqlite3', 'dianbao_mobile'
 s.pod_target_xcconfig = { 'ENABLE_USER_SCRIPT_SANDBOXING' => 'NO', 'LIBRARY_SEARCH_PATHS' => '$(inherited) "$(PODS_CONFIGURATION_BUILD_DIR)/MagicChatSDKCore"' }
 s.user_target_xcconfig = { 'LIBRARY_SEARCH_PATHS' => '$(inherited) "$(PODS_CONFIGURATION_BUILD_DIR)/MagicChatSDKCore"' }
 s.script_phase = { :name => 'Build shared client core', :execution_position => :before_compile,
   :input_files => ['${PODS_TARGET_SRCROOT}/../../../../sdk/dist/core.wasm', '${PODS_TARGET_SRCROOT}/../../../../sdk/native/src/lib.rs', '${PODS_TARGET_SRCROOT}/../../../../sdk/native/src/ffi.rs'],
   :script => 'sh "$PODS_TARGET_SRCROOT/build-core.sh"', :output_files => ['$(PODS_CONFIGURATION_BUILD_DIR)/MagicChatSDKCore/libdianbao_mobile.a'] }
end
