package cloud.baizhi.push;

import android.content.Intent;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.text.TextUtils;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;

/** Vendor transport adaptation only. The shared core interprets and authorizes payloads. */
public final class NativePushResponse {
 public interface Listener { void response(Map<String,Object> response); }
 public static volatile Listener listener;
 private static Map<String,Object> last;
 private static SharedPreferences preferences;
 private static final Set<String> consumed = new LinkedHashSet<>();
 public static synchronized void initialize(Context context) {
  if(preferences!=null)return;
  preferences=context.getApplicationContext().getSharedPreferences("magicchat_push_responses",Context.MODE_PRIVATE);
  String stored=preferences.getString("consumed","");
  if(stored!=null&&!stored.isEmpty())Collections.addAll(consumed,stored.split("\n"));
  if(last!=null&&consumed.contains(last.get("identifier")))last=null;
 }
 public static synchronized Map<String,Object> last() { return last; }
 public static synchronized void clear() {
  if(last!=null) {
   consumed.add((String)last.get("identifier"));
   while(consumed.size()>128)consumed.remove(consumed.iterator().next());
   // The OS can restore the same launch Intent after process death.
   if(preferences!=null)preferences.edit().putString("consumed",TextUtils.join("\n",consumed)).commit();
  }
  last=null;
 }
 public static void fromJSON(String raw) { json(raw); }
 private static boolean json(String raw) {
  if(raw==null||raw.length()>8192)return false;
  try { return publish(object(new JSONObject(raw))); } catch(Exception ignored) {return false;}
 }
 public static void fromMap(Map<String,String> map) {
  if(map!=null)publish(new TreeMap<String,Object>(map));
 }
 public static void fromIntent(Intent intent) {
  if(intent==null)return;
  Bundle extras=intent.getExtras();if(extras==null)return;
  try {
   Object message=extras.get("key_message");
   if(message!=null&&"com.xiaomi.mipush.sdk.MiPushMessage".equals(message.getClass().getName())) {
    try { if(json((String)message.getClass().getMethod("getContent").invoke(message)))return; }
    catch(ReflectiveOperationException ignored) {}
   }
   // These are vendor transport envelope names, not application protocol fields.
   for(String key:new String[]{"payload","data","params","action_parameters","selfDefineContentString"}) {
    Object value=extras.get(key);
    if(value instanceof String && json((String)value))return;
    if(value instanceof Bundle && publish(bundle((Bundle)value)))return;
   }
   publish(bundle(extras));
  }catch(RuntimeException ignored){}
 }
 private static Map<String,Object> bundle(Bundle value) {
  Map<String,Object> out=new TreeMap<>();
  for(String key:value.keySet()) {
   Object item=value.get(key);
   if(item instanceof Bundle)out.put(key,bundle((Bundle)item));
   else if(item instanceof String||item instanceof Number||item instanceof Boolean)out.put(key,item);
  }
  return out;
 }
 private static Map<String,Object> object(JSONObject value) throws Exception {
  Map<String,Object> out=new TreeMap<>();
  Iterator<String> keys=value.keys();
  while(keys.hasNext()) {
   String key=keys.next();Object item=value.get(key);
   if(item instanceof JSONObject)out.put(key,object((JSONObject)item));
   else if(item instanceof String||item instanceof Number||item instanceof Boolean)out.put(key,item);
  }
  return out;
 }
 private static String canonical(Map<String,Object> data) {
  StringBuilder raw=new StringBuilder("{");
  for(Map.Entry<String,Object> entry:new TreeMap<>(data).entrySet()) {
   if(raw.length()>1)raw.append(',');
   raw.append(JSONObject.quote(entry.getKey())).append(':');
   Object value=entry.getValue();
   if(value instanceof Map)raw.append(canonical((Map<String,Object>)value));
   else if(value instanceof String)raw.append(JSONObject.quote((String)value));
   else raw.append(String.valueOf(value));
  }
  return raw.append('}').toString();
 }
 private static boolean publish(Map<String,Object> data) {
  if(data.isEmpty())return false;
  try {
   String raw=canonical(data);if(raw.length()>8192)return false;
   byte[] digest=MessageDigest.getInstance("SHA-256").digest(raw.getBytes(StandardCharsets.UTF_8));
   StringBuilder key=new StringBuilder("native:");for(byte b:digest)key.append(String.format(Locale.ROOT,"%02x",b&255));
   Map<String,Object> response=new HashMap<>();response.put("data",data);response.put("date",System.currentTimeMillis());response.put("identifier",key.toString());
   synchronized(NativePushResponse.class) { if(consumed.contains(response.get("identifier"))||(last!=null&&response.get("identifier").equals(last.get("identifier"))))return true;last=response; }
   Listener current=listener;if(current!=null)current.response(response);
   return true;
  }catch(Exception ignored){return false;}
 }
 private NativePushResponse(){}
}
