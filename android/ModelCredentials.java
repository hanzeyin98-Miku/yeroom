package app.yeroom.reader;

import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import org.json.JSONObject;

import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class ModelCredentials {
    private static final String ALIAS = "yeroom-model-credentials";
    private static final String ENTRY = "protected_model";
    private final SharedPreferences preferences;

    ModelCredentials(SharedPreferences preferences) {
        this.preferences = preferences;
    }

    static final class InvalidSettings extends Exception {
        InvalidSettings(String message) { super(message); }
    }

    private SecretKey secretKey(boolean create) throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        SecretKey key = (SecretKey) store.getKey(ALIAS, null);
        if (key != null || !create) return key;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build());
        return generator.generateKey();
    }

    synchronized JSONObject read() throws Exception {
        String entry = preferences.getString(ENTRY, null);
        if (entry == null) return null;
        JSONObject stored = new JSONObject(entry);
        SecretKey key = secretKey(false);
        if (key == null) throw new InvalidSettings("已保存的密钥无法读取，请重新接入。");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, Base64.decode(stored.getString("iv"), Base64.NO_WRAP)));
        byte[] decoded = cipher.doFinal(Base64.decode(stored.getString("sealed"), Base64.NO_WRAP));
        return new JSONObject(new String(decoded, StandardCharsets.UTF_8));
    }

    synchronized JSONObject save(JSONObject settings) throws Exception {
        String endpoint = settings.optString("endpoint", "");
        String model = settings.optString("model", "").trim();
        String key = settings.optString("key", "").trim();
        URL url;
        try { url = new URL(endpoint); }
        catch (Exception error) { throw new InvalidSettings("请填写有效的 HTTPS 模型接口地址。"); }
        if (endpoint.length() > 2048 || !"https".equals(url.getProtocol()) || url.getHost().isEmpty() ||
            url.getUserInfo() != null || url.getQuery() != null || url.getRef() != null ||
            !url.getPath().endsWith("/chat/completions") || model.isEmpty() || model.length() > 160) {
            throw new InvalidSettings("请填写有效的接口地址和模型名称。");
        }
        if (key.isEmpty()) {
            JSONObject previous = read();
            if (previous != null && endpoint.equals(previous.getString("endpoint"))) key = previous.getString("key");
        }
        if (key.isEmpty() || key.length() > 2048 || key.indexOf('\r') >= 0 || key.indexOf('\n') >= 0) {
            throw new InvalidSettings("首次接入或更换接口地址时，请填写 API 密钥。");
        }
        JSONObject credentials = new JSONObject().put("endpoint", endpoint).put("model", model).put("key", key);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, secretKey(true));
        byte[] sealed = cipher.doFinal(credentials.toString().getBytes(StandardCharsets.UTF_8));
        JSONObject stored = new JSONObject().put("iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
            .put("sealed", Base64.encodeToString(sealed, Base64.NO_WRAP));
        if (!preferences.edit().putString(ENTRY, stored.toString()).commit()) throw new InvalidSettings("密钥保存失败，请重试。");
        return status(credentials);
    }

    synchronized JSONObject clear() throws Exception {
        if (!preferences.edit().remove(ENTRY).commit()) throw new InvalidSettings("密钥移除失败，请重试。");
        return status(null);
    }

    static JSONObject status(JSONObject credentials) throws Exception {
        JSONObject result = new JSONObject().put("configured", credentials != null);
        if (credentials != null) result.put("endpoint", credentials.getString("endpoint")).put("model", credentials.getString("model"));
        return result;
    }
}
