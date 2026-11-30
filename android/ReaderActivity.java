package app.yeroom.reader;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.HttpsURLConnection;

public final class ReaderActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final String ORIGIN = "https://" + HOST + "/";
    private static final int BOOK_PICKER = 102;
    private static final int PAPER = Color.rgb(246, 244, 238);
    private static final int NIGHT = Color.rgb(24, 30, 25);
    private final ExecutorService answers = Executors.newSingleThreadExecutor();
    private ValueCallback<Uri[]> upload;
    private WebView web;
    private FrameLayout root;
    private ModelCredentials modelCredentials;

    @Override public void onCreate(Bundle savedState) {
        super.onCreate(savedState);
        modelCredentials = new ModelCredentials(getSharedPreferences("model", MODE_PRIVATE));
        root = new FrameLayout(this);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets edges = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(edges.left, edges.top, edges.right, edges.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        web = new WebView(this);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.setWebViewClient(new LocalClient());
        web.setWebChromeClient(new BookPicker());
        web.addJavascriptInterface(new ModelBridge(), "AndroidReader");
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        setContentView(root);
        applyTheme(getPreferences(MODE_PRIVATE).getBoolean("night", false));
        web.loadUrl(ORIGIN + "index.html");
    }

    private void applyTheme(boolean night) {
        int color = night ? NIGHT : PAPER;
        getWindow().setStatusBarColor(color);
        getWindow().setNavigationBarColor(color);
        root.setBackgroundColor(color);
        web.setBackgroundColor(color);
        if (Build.VERSION.SDK_INT >= 30 && getWindow().getInsetsController() != null) {
            int light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            getWindow().getInsetsController().setSystemBarsAppearance(night ? 0 : light, light);
        } else {
            int light = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            getWindow().getDecorView().setSystemUiVisibility(night ? 0 : light);
        }
    }

    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        dispatchToReader("yeroom-system-theme");
    }

    @Override protected void onPause() {
        dispatchToReader("yeroom-native-pause");
        super.onPause();
    }

    @Override protected void onResume() {
        super.onResume();
        dispatchToReader("yeroom-native-resume");
    }

    private void dispatchToReader(String event) {
        if (web != null) web.evaluateJavascript("window.dispatchEvent(new Event('" + event + "'))", null);
    }

    private boolean internal(Uri uri) {
        return "https".equals(uri.getScheme()) && HOST.equals(uri.getHost()) && uri.getPort() == -1;
    }

    private final class LocalClient extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return !internal(request.getUrl());
        }

        @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (!internal(uri)) return missing();
            String path = uri.getPath();
            if (path == null || !(path.matches("/[a-z-]+\\.(html|css|js)") ||
                path.matches("/pdfjs/(?:pdf(?:\\.worker)?\\.min\\.mjs|(?:cmaps|standard_fonts|iccs|wasm)/[A-Za-z0-9_-]+\\.(?:bcmap|ttf|pfb|icc|wasm|js))") ||
                path.matches("/ocr/(?:tesseract\\.min\\.js|worker\\.min\\.js|core/[a-z0-9-]+\\.wasm(?:\\.js)?|lang/[a-z_]+\\.traineddata\\.gz)"))) return missing();
            String mime;
            if (path.endsWith(".html")) mime = "text/html";
            else if (path.endsWith(".css")) mime = "text/css";
            else if (path.endsWith(".js") || path.endsWith(".mjs")) mime = "text/javascript";
            else if (path.endsWith(".wasm")) mime = "application/wasm";
            else if (path.endsWith(".ttf")) mime = "font/ttf";
            else mime = "application/octet-stream";
            try {
                return new WebResourceResponse(mime, mime.startsWith("text/") ? "UTF-8" : null, getAssets().open(path.substring(1)));
            } catch (Exception unused) {
                return missing();
            }
        }

        private WebResourceResponse missing() {
            return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
        }
    }

    private final class BookPicker extends WebChromeClient {
        @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams parameters) {
            if (upload != null) upload.onReceiveValue(null);
            upload = callback;
            Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
            try {
                startActivityForResult(picker, BOOK_PICKER);
            } catch (ActivityNotFoundException unavailable) {
                upload.onReceiveValue(null);
                upload = null;
            }
            return true;
        }
    }

    @Override protected void onActivityResult(int request, int result, Intent intent) {
        super.onActivityResult(request, result, intent);
        if (request != BOOK_PICKER || upload == null) return;
        Uri selected = result == RESULT_OK && intent != null ? intent.getData() : null;
        upload.onReceiveValue(selected != null && "content".equals(selected.getScheme()) ? new Uri[] { selected } : null);
        upload = null;
    }

    private final class ModelBridge {
        @JavascriptInterface public boolean isSystemDark() {
            return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        }

        @JavascriptInterface public void setNightTheme(boolean night) {
            getPreferences(MODE_PRIVATE).edit().putBoolean("night", night).apply();
            runOnUiThread(() -> {
                if (!isDestroyed()) applyTheme(night);
            });
        }

        @JavascriptInterface public String modelSettings(String method, String payload) {
            try {
                if ("GET".equals(method)) return ModelCredentials.status(modelCredentials.read()).toString();
                if ("PUT".equals(method) && payload != null && payload.length() <= 12000) return modelCredentials.save(new JSONObject(payload)).toString();
                if ("DELETE".equals(method)) return modelCredentials.clear().toString();
                throw new ModelCredentials.InvalidSettings("模型设置格式有误。");
            } catch (Exception failure) {
                String message = failure instanceof ModelCredentials.InvalidSettings ? failure.getMessage() :
                    "本机加密凭据无法读取或写入，请重新填写密钥后保存。";
                return "{\"error\":" + JSONObject.quote(message) + "}";
            }
        }

        @JavascriptInterface public void answer(String id, String payload) {
            if (id == null || !id.matches("[a-f0-9-]{36}") || payload == null || payload.length() > 120000) return;
            answers.execute(() -> {
                JSONObject response = new JSONObject();
                try {
                    response.put("text", askModel(new JSONObject(payload)));
                } catch (Exception failure) {
                    try {
                        response.put("error", failure instanceof ModelError ? failure.getMessage() :
                            "无法连接模型，请检查网络和模型设置。");
                    } catch (Exception unused) { return; }
                }
                String json = response.toString().replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
                runOnUiThread(() -> {
                    if (!isFinishing() && !isDestroyed()) {
                        web.evaluateJavascript("window.dispatchEvent(new CustomEvent('yeroom-ai-" + id + "',{detail:" + json + "}))", null);
                    }
                });
            });
        }
    }

    private String askModel(JSONObject payload) throws Exception {
        JSONObject credentials = modelCredentials.read();
        if (credentials == null) throw new ModelError("请先在设置中接入 AI 模型。");
        URL url = new URL(credentials.getString("endpoint"));
        String key = credentials.getString("key");
        HttpsURLConnection connection = (HttpsURLConnection) url.openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setRequestMethod("POST");
            connection.setRequestProperty("Authorization", "Bearer " + key);
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setConnectTimeout(10000);
            connection.setReadTimeout(28000);
            connection.setDoOutput(true);
            byte[] bytes = new JSONObject().put("model", credentials.getString("model"))
                .put("messages", payload.getJSONArray("messages")).put("stream", false)
                .toString().getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream output = connection.getOutputStream()) { output.write(bytes); }
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) throw new ModelError("模型接口返回 " + status + "，请检查地址、模型与密钥。");
            try (InputStream input = connection.getInputStream(); ByteArrayOutputStream body = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[8192];
                int length;
                while ((length = input.read(buffer)) != -1) {
                    if (body.size() + length > 1024 * 1024) throw new ModelError("模型响应太长。");
                    body.write(buffer, 0, length);
                }
                String text = new JSONObject(body.toString("UTF-8")).getJSONArray("choices")
                    .getJSONObject(0).getJSONObject("message").optString("content", "").trim();
                if (text.isEmpty()) throw new ModelError("模型没有返回文字回答。");
                return text.substring(0, Math.min(text.length(), 16000));
            }
        } finally {
            connection.disconnect();
        }
    }

    private static final class ModelError extends Exception {
        ModelError(String message) { super(message); }
    }

    @Override public void onBackPressed() {
        web.evaluateJavascript("typeof window.yeroomBack === 'function' && window.yeroomBack()", result -> {
            if (!"true".equals(result)) finish();
        });
    }

    @Override protected void onDestroy() {
        if (upload != null) upload.onReceiveValue(null);
        answers.shutdownNow();
        web.destroy();
        super.onDestroy();
    }
}
