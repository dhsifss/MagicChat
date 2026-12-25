import {
  IntegrationProvider,
  useIntegrationModules,
} from "@/providers/integration-provider";
import { MobileRTCProvider } from "@/features/rtc/rtc-provider";
import {
  DocumentSurfaceHost,
  useRetainedDocumentSurface,
} from "@/features/documents/document-surface";
import { Redirect, Stack, usePathname, useRouter } from "expo-router";
import { useEffect } from "react";
import { Platform } from "react-native";

import { useAuth } from "@/providers/auth-provider";
import { ChatRecordProvider } from "@/features/chat-records/chat-record-provider";
import { useXGUITheme } from "@/xgui";

function DocumentWarmup() {
  const router = useRouter();
  const enabled = useIntegrationModules()?.documentsEnabled === true;
  const retained = useRetainedDocumentSurface();
  // Android incognito WebViews clear the shared CookieManager when mounted.
  // A notification can cover an editor without unmounting its surface; the
  // pathname alone cannot tell whether its browser session is still in use.
  const busy = ["/office/documents", "/qr-webview"].includes(usePathname());
  useEffect(() => {
    if (Platform.OS === "web" || !enabled || busy || retained) return;
    // Preload the actual stack screen, not a second WebView: WKWebView's
    // non-persistent cookies belong to that instance alone.
    const idle = requestIdleCallback(() =>
      router.prefetch("/office/documents"),
    );
    return () => cancelIdleCallback(idle);
  }, [enabled, busy, retained, router]);
  return null;
}

export default function AppStackLayout() {
  const { generation, isAuthenticated, isHydrated, session } = useAuth();
  const { colors } = useXGUITheme();

  if (!isHydrated) return null;

  if (!isAuthenticated) {
    return <Redirect href="/server-management" />;
  }

  return (
    <IntegrationProvider>
      <MobileRTCProvider>
        <ChatRecordProvider
          scopeKey={JSON.stringify([
            session?.id,
            session?.url,
            session?.userId,
            generation,
          ])}
        >
          <DocumentSurfaceHost>
            <DocumentWarmup />
            <Stack
              screenOptions={{
                contentStyle: { backgroundColor: colors.background0 },
                headerShown: false,
              }}
            >
              <Stack.Screen name="(drawer)" />
              <Stack.Screen name="create-group" />
              <Stack.Screen
                name="send-to"
                options={{ animation: "ios_from_right" }}
              />
              <Stack.Screen
                name="conversation/[conversationId]"
                options={{ animation: "ios_from_right" }}
              />
              <Stack.Screen
                name="chat-records/[recordId]"
                options={{ animation: "ios_from_right" }}
              />
              <Stack.Screen name="conversation/[conversationId]/details" />
              <Stack.Screen name="conversation/[conversationId]/report" />
              <Stack.Screen name="conversation/[conversationId]/add-members" />
              <Stack.Screen name="conversation/[conversationId]/edit-group/[field]" />
              <Stack.Screen name="conversation/[parentConversationId]/topic/[conversationId]" />
              <Stack.Screen name="entity/[entityType]/[entityId]" />
              <Stack.Screen name="contacts/[category]" />
              <Stack.Screen name="office/projects" />
              <Stack.Screen
                name="office/documents"
                options={{ animation: "none" }}
              />
              <Stack.Screen name="search" />
              <Stack.Screen name="profile" />
              <Stack.Screen name="profile-nickname" />
              <Stack.Screen name="account-deactivation" />
              <Stack.Screen name="qr-scanner" />
              <Stack.Screen name="qr-result" />
              <Stack.Screen name="qr-webview" />
              <Stack.Screen name="storage" />
            </Stack>
          </DocumentSurfaceHost>
        </ChatRecordProvider>
      </MobileRTCProvider>
    </IntegrationProvider>
  );
}
