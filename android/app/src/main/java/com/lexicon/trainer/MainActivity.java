package com.lexicon.trainer;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.util.Base64;
import android.util.Log;
import android.view.View;
import android.view.Window;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.Locale;
import java.util.Set;

import org.json.JSONArray;
import org.json.JSONObject;

@SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
public class MainActivity extends Activity {
  private static final String TAG = "LexiconWeb";
  private static final String ENTRY_URL = "file:///android_asset/index.html";
  private static final int FILE_CHOOSER_REQ = 1001;

  private WebView webView;
  private ValueCallback<Uri[]> filePathCallback;
  private TextToSpeech tts;
  private volatile boolean ttsReady = false;
  private String currentUttId = null;

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);

    Window window = getWindow();
    window.setStatusBarColor(Color.parseColor("#0d152b"));
    window.setNavigationBarColor(Color.parseColor("#0d152b"));
    window.getDecorView().setSystemUiVisibility(0);
    setVolumeControlStream(AudioManager.STREAM_MUSIC);

    webView = new WebView(this);
    webView.setBackgroundColor(Color.parseColor("#0d152b"));
    setContentView(webView);

    WebSettings s = webView.getSettings();
    s.setJavaScriptEnabled(true);
    s.setDomStorageEnabled(true);
    s.setDatabaseEnabled(true);
    s.setAllowFileAccess(true);
    s.setAllowContentAccess(true);
    s.setAllowFileAccessFromFileURLs(true);
    s.setAllowUniversalAccessFromFileURLs(true);
    s.setMediaPlaybackRequiresUserGesture(false);
    s.setSupportZoom(false);
    s.setBuiltInZoomControls(false);
    s.setDisplayZoomControls(false);
    s.setSupportMultipleWindows(false);
    s.setJavaScriptCanOpenWindowsAutomatically(false);
    s.setTextZoom(100);
    s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
    s.setLoadWithOverviewMode(false);
    s.setUseWideViewPort(true);

    webView.addJavascriptInterface(new TTSBridge(), "AndroidTTS");
    webView.addJavascriptInterface(new FileBridge(), "AndroidFile");

    webView.setWebViewClient(new WebViewClient() {
      @Override
      public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP && request != null && request.getUrl() != null) {
          return handleUri(request.getUrl());
        }
        return false;
      }

      @Override
      public boolean shouldOverrideUrlLoading(WebView view, String url) {
        if (url == null) return false;
        return handleUri(Uri.parse(url));
      }

      private boolean handleUri(Uri uri) {
        String url = uri.toString();
        if (url.startsWith("file:///android_asset/")) return false;
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();
        if (scheme.equals("http") || scheme.equals("https")) {
          openExternal(uri);
          return true;
        }
        if (scheme.equals("blob")) {
          // blob 下载由 android-bridge.js 拦截处理；这里兜底阻止跳走
          return true;
        }
        if (scheme.length() > 0 && !scheme.equals("javascript") && !scheme.equals("about") && !scheme.equals("data")) {
          openExternal(uri);
          return true;
        }
        return true;
      }

      private void openExternal(Uri uri) {
        try {
          startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException e) {
          toast("没有找到能打开该链接的应用");
        }
      }
    });

    webView.setWebChromeClient(new WebChromeClient() {
      @Override
      public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
        if (filePathCallback != null) {
          try { filePathCallback.onReceiveValue(null); } catch (Exception ignored) {}
        }
        filePathCallback = callback;
        try {
          Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
          intent.addCategory(Intent.CATEGORY_OPENABLE);
          intent.setType("*/*");
          startActivityForResult(Intent.createChooser(intent, "选择要导入的文件"), FILE_CHOOSER_REQ);
          return true;
        } catch (Exception e) {
          filePathCallback = null;
          toast("无法打开文件选择器");
          return false;
        }
      }

      @Override
      public boolean onConsoleMessage(ConsoleMessage cm) {
        Log.d(TAG, cm.message() + " @" + cm.lineNumber() + " " + cm.sourceId());
        return true;
      }
    });

    // 非 blob 的直接下载链接交给系统浏览器
    webView.setDownloadListener(new android.webkit.DownloadListener() {
      @Override
      public void onDownloadStart(String url, String userAgent, String contentDisposition, String mimetype, long contentLength) {
        if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
          try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); } catch (Exception ignored) {}
        }
      }
    });

    initTts();
    webView.loadUrl(ENTRY_URL);
  }

  private void initTts() {
    try {
      tts = new TextToSpeech(getApplicationContext(), new TextToSpeech.OnInitListener() {
        @Override
        public void onInit(final int status) {
          ttsReady = (status == TextToSpeech.SUCCESS);
          if (ttsReady && tts != null) {
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
              @Override public void onStart(String utteranceId) {}
              @Override public void onDone(String utteranceId) { notifyTtsDone(utteranceId, true); }
              @Override public void onError(String utteranceId) { notifyTtsDone(utteranceId, false); }
            });
          } else {
            Log.w(TAG, "System TextToSpeech init failed: " + status);
          }
          if (webView != null) {
            webView.post(new Runnable() {
              @Override public void run() {
                if (webView != null) {
                  webView.evaluateJavascript("try{if(window.speechSynthesis&&window.speechSynthesis.onvoiceschanged){window.speechSynthesis.onvoiceschanged();}}catch(e){}", null);
                }
              }
            });
          }
        }
      });
    } catch (Exception e) {
      Log.w(TAG, "TTS init exception", e);
      ttsReady = false;
    }
  }

  private void notifyTtsDone(final String utteranceId, final boolean ok) {
    if (webView == null) return;
    webView.post(new Runnable() {
      @Override public void run() {
        synchronized (MainActivity.this) {
          if (utteranceId == null || !utteranceId.equals(currentUttId)) return;
          currentUttId = null;
        }
        if (webView != null) {
          webView.evaluateJavascript("try{window.__androidTtsDone&&window.__androidTtsDone(" + (ok ? "true" : "false") + ");}catch(e){}", null);
        }
      }
    });
  }

  private void speakInternal(final String text, final float rate, final String lang, final String voiceName, final int retriesLeft) {
    if (text == null || text.length() == 0) return;
    runOnUiThread(new Runnable() {
      @Override public void run() {
        if (!ttsReady || tts == null) {
          if (retriesLeft > 0) {
            if (webView != null) {
              webView.postDelayed(new Runnable() {
                @Override public void run() { speakInternal(text, rate, lang, voiceName, retriesLeft - 1); }
              }, 700);
            }
          } else {
            notifyTtsDone("missing", false);
            webViewEvaluateDoneFalse();
          }
          return;
        }
        try {
          tts.stop();
          Locale loc = "en-GB".equalsIgnoreCase(lang) || (lang != null && lang.toLowerCase().startsWith("en-gb")) ? Locale.UK : Locale.US;
          tts.setLanguage(loc);
          boolean voiceSet = false;
          if (voiceName != null && voiceName.length() > 0) {
            Set<Voice> voices = tts.getVoices();
            if (voices != null) {
              for (Voice v : voices) {
                if (voiceName.equals(v.getName())) {
                  tts.setVoice(v);
                  voiceSet = true;
                  break;
                }
              }
            }
          }
          tts.setSpeechRate(Math.max(0.4f, Math.min(1.6f, rate)));
          Bundle params = new Bundle();
          params.putInt(TextToSpeech.Engine.KEY_PARAM_STREAM, AudioManager.STREAM_MUSIC);
          params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1.0f);
          String uttId = "u" + System.nanoTime();
          synchronized (MainActivity.this) {
            currentUttId = uttId;
          }
          tts.speak(text, TextToSpeech.QUEUE_FLUSH, params, uttId);
        } catch (Exception e) {
          Log.w(TAG, "tts.speak failed", e);
          synchronized (MainActivity.this) { currentUttId = null; }
          if (webView != null) webView.evaluateJavascript("try{window.__androidTtsDone&&window.__androidTtsDone(false);}catch(e){}", null);
        }
      }
    });
  }

  private void webViewEvaluateDoneFalse() {
    if (webView != null) {
      webView.post(new Runnable() {
        @Override public void run() {
          if (webView != null) webView.evaluateJavascript("try{window.__androidTtsDone&&window.__androidTtsDone(false);}catch(e){}", null);
        }
      });
    }
  }

  private class TTSBridge {
    @JavascriptInterface
    public void speak(String text, float rate, String lang, String voiceName) {
      speakInternal(text, rate, lang, voiceName, 4);
    }

    @JavascriptInterface
    public void stop() {
      runOnUiThread(new Runnable() {
        @Override public void run() {
          synchronized (MainActivity.this) { currentUttId = null; }
          try { if (tts != null) tts.stop(); } catch (Exception ignored) {}
        }
      });
    }

    @JavascriptInterface
    public String getVoicesJson() {
      JSONArray arr = new JSONArray();
      try {
        if (tts != null && ttsReady) {
          Set<Voice> vs = tts.getVoices();
          if (vs != null) {
            for (Voice v : vs) {
              Locale loc = v.getLocale();
              if (loc == null) continue;
              String lg = loc.getLanguage();
              if (lg == null || !lg.toLowerCase().startsWith("en")) continue;
              JSONObject o = new JSONObject();
              o.put("name", v.getName());
              o.put("lang", loc.toString().replace('_', '-'));
              o.put("voiceURI", v.getName());
              o.put("localService", !v.isNetworkConnectionRequired());
              arr.put(o);
            }
          }
        }
      } catch (Exception e) {
        Log.w(TAG, "getVoicesJson error", e);
      }
      return arr.toString();
    }
  }

  private class FileBridge {
    @JavascriptInterface
    public void saveBase64(final String filename, final String base64, final String mime) {
      new Thread(new Runnable() {
        @Override public void run() {
          String msg;
          try {
            String safe = sanitizeFilename(filename);
            byte[] bytes = Base64.decode(base64 == null ? "" : base64, Base64.DEFAULT);
            String cleanMime = "application/octet-stream";
            if (mime != null && mime.length() > 0) {
              cleanMime = mime.split(";")[0].trim();
              if (cleanMime.length() == 0) cleanMime = "application/octet-stream";
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
              ContentValues cv = new ContentValues();
              cv.put(MediaStore.Downloads.DISPLAY_NAME, safe);
              cv.put(MediaStore.Downloads.MIME_TYPE, cleanMime);
              cv.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + File.separator + "Lingbloom");
              Uri collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
              Uri item = getContentResolver().insert(collection, cv);
              if (item == null) throw new IllegalStateException("无法创建下载文件");
              OutputStream os = getContentResolver().openOutputStream(item);
              if (os == null) throw new IllegalStateException("无法写入下载目录");
              os.write(bytes);
              os.flush();
              os.close();
              msg = "已导出到 下载/Lingbloom/" + safe;
            } else {
              File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
              if (dir == null) dir = getFilesDir();
              if (!dir.exists()) dir.mkdirs();
              File f = new File(dir, safe);
              FileOutputStream fos = new FileOutputStream(f);
              fos.write(bytes);
              fos.flush();
              fos.close();
              msg = "已导出到 " + f.getAbsolutePath();
            }
          } catch (Exception e) {
            Log.w(TAG, "saveBase64 failed", e);
            msg = "导出失败：" + e.getMessage();
          }
          final String finalMsg = msg;
          runOnUiThread(new Runnable() {
            @Override public void run() { toast(finalMsg); }
          });
        }
      }).start();
    }

    private String sanitizeFilename(String filename) {
      String raw = filename == null ? "" : filename;
      raw = new File(raw).getName().replaceAll("[\\\\/:*?\"<>|]", "_").trim();
      if (raw.length() == 0) raw = "lexicon_export.txt";
      return raw;
    }

    // 原生私有文件学习记录镜像：WebView 存储被系统回收或异常清空时仍可找回学习记录
    // 注：@JavascriptInterface 方法运行在 WebView 的 JavaBridge 后台线程，可直接做同步小文件读写
    @JavascriptInterface
    public String saveStateBackup(String json) {
      try {
        if (json == null || json.length() == 0) return "error:empty";
        File dir = getFilesDir();
        if (dir == null) return "error:no_files_dir";
        File target = new File(dir, "lingbloom_state_backup.json");
        File tmp = new File(dir, "lingbloom_state_backup.json.tmp");
        FileOutputStream fos = new FileOutputStream(tmp);
        try {
          fos.write(json.getBytes("UTF-8"));
          fos.flush();
          try { fos.getFD().sync(); } catch (Exception ignored) {}
        } finally {
          fos.close();
        }
        if (target.exists() && !target.delete()) {
          Log.w(TAG, "old state backup delete returned false");
        }
        if (!tmp.renameTo(target)) {
          // 个别文件系统 rename 失败时兜底直接覆盖写
          FileOutputStream direct = new FileOutputStream(target);
          try {
            direct.write(json.getBytes("UTF-8"));
            direct.flush();
          } finally {
            direct.close();
          }
          tmp.delete();
        }
        return "ok";
      } catch (Exception e) {
        Log.w(TAG, "saveStateBackup failed", e);
        return "error:" + e.getMessage();
      }
    }

    @JavascriptInterface
    public String readStateBackup() {
      FileInputStream fis = null;
      try {
        File dir = getFilesDir();
        if (dir == null) return "";
        File target = new File(dir, "lingbloom_state_backup.json");
        if (!target.exists()) return "";
        fis = new FileInputStream(target);
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int n;
        int total = 0;
        while ((n = fis.read(buf)) != -1) {
          total += n;
          if (total > 32 * 1024 * 1024) return "";
          bos.write(buf, 0, n);
        }
        return new String(bos.toByteArray(), "UTF-8");
      } catch (Exception e) {
        Log.w(TAG, "readStateBackup failed", e);
        return "";
      } finally {
        if (fis != null) { try { fis.close(); } catch (Exception ignored) {} }
      }
    }

    @JavascriptInterface
    public void copyText(final String text) {
      runOnUiThread(new Runnable() {
        @Override public void run() {
          try {
            ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null) {
              cm.setPrimaryClip(ClipData.newPlainText("lexicon", text == null ? "" : text));
              toast("已复制到剪贴板");
            }
          } catch (Exception e) {
            toast("复制失败");
          }
        }
      });
    }
  }

  private void toast(String msg) {
    try { Toast.makeText(this, msg, Toast.LENGTH_LONG).show(); } catch (Exception ignored) {}
  }

  @Override
  protected void onActivityResult(int requestCode, int resultCode, Intent data) {
    super.onActivityResult(requestCode, resultCode, data);
    if (requestCode == FILE_CHOOSER_REQ) {
      if (filePathCallback != null) {
        Uri[] results = null;
        if (resultCode == RESULT_OK && data != null && data.getData() != null) {
          results = new Uri[] { data.getData() };
        }
        try { filePathCallback.onReceiveValue(results); } catch (Exception ignored) {}
        filePathCallback = null;
      }
    }
  }

  @Override
  public void onBackPressed() {
    if (webView == null) {
      super.onBackPressed();
      return;
    }
    webView.evaluateJavascript(
      "(function(){try{if(window.UIKit&&window.UIKit.isModalOpen&&window.UIKit.isModalOpen()){window.UIKit.closeTopModal();return 'closed';}}catch(e){}return 'none';})()",
      new ValueCallback<String>() {
        @Override public void onReceiveValue(String value) {
          if ("\"closed\"".equals(value)) return;
          if (webView != null && webView.canGoBack()) {
            webView.goBack();
          } else {
            MainActivity.super.onBackPressed();
          }
        }
      }
    );
  }

  @Override
  protected void onPause() {
    try {
      if (webView != null) {
        // 切后台前先让 JS 把学习进度同步落盘并写原生文件备份
        webView.evaluateJavascript("try{if(window.TrainerStorage)window.TrainerStorage.flush();}catch(e){}", null);
        webView.onPause();
      }
    } catch (Exception ignored) {}
    super.onPause();
  }

  @Override
  protected void onResume() {
    super.onResume();
    try { if (webView != null) webView.onResume(); } catch (Exception ignored) {}
  }

  @Override
  protected void onDestroy() {
    try {
      if (filePathCallback != null) { filePathCallback.onReceiveValue(null); filePathCallback = null; }
      if (tts != null) { tts.stop(); tts.shutdown(); tts = null; }
      if (webView != null) {
        webView.stopLoading();
        webView.loadUrl("about:blank");
        webView.removeAllViews();
        webView.destroy();
        webView = null;
      }
    } catch (Exception ignored) {}
    super.onDestroy();
  }
}
