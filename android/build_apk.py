#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build signed Android APK for Lingbloom without Gradle (uses SDK build-tools directly).

Note: Windows aapt2 / zipalign fail on non-ASCII command-line paths, so all intermediate
native build steps run inside an ASCII-only temp staging directory. Source files and the
final signed APK stay in the project directory.

Signing credentials are NEVER hardcoded or committed to git. They are resolved in order:
  1. Environment variables: LEXICON_STORE_PASS, LEXICON_KEY_PASS, LEXICON_KEY_ALIAS
  2. Local untracked file: android/keystore/keystore.local.json
     (see android/keystore/keystore.local.example.json)
  3. On a clean checkout with no keystore yet: a random password is generated and saved
     into android/keystore/keystore.local.json for subsequent local rebuilds.

Usage:
    python scripts/build_html.py
    python android/build_apk.py

Environment overrides (optional):
    LEXICON_ANDROID_SDK  Android SDK path (or ANDROID_HOME / ANDROID_SDK_ROOT)
    JAVA_HOME            JDK 17+ path (or uses javac on PATH)
    LEXICON_KEYSTORE     custom keystore file path
    LEXICON_APK_STAGE    temp staging dir (must be an ASCII-only path)
"""
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT_ROOT = HERE.parent
SRC_RES = HERE / "app" / "src" / "main" / "res"
SRC_JAVA = HERE / "app" / "src" / "main" / "java"
SRC_ASSETS = HERE / "app" / "src" / "main" / "assets"
MANIFEST = HERE / "app" / "src" / "main" / "AndroidManifest.xml"
BRIDGE_JS = SRC_ASSETS / "android-bridge.js"
KEYSTORE = Path(os.environ.get("LEXICON_KEYSTORE", str(HERE / "keystore" / "lexicon.keystore")))
KEYSTORE_LOCAL_CFG = HERE / "keystore" / "keystore.local.json"

# Final deliverable placed in learning tool root
OUT_APK = PROJECT_ROOT / "Lingbloom.apk"


def find_sdk():
    for cand in (
        os.environ.get("LEXICON_ANDROID_SDK"),
        os.environ.get("ANDROID_SDK_ROOT"),
        os.environ.get("ANDROID_HOME"),
        r"D:\D_env\android_sdk",
        os.path.join(os.environ.get("LOCALAPPDATA", ""), "Android", "Sdk"),
    ):
        if cand and (Path(cand) / "build-tools").is_dir():
            return Path(cand)
    raise RuntimeError("Android SDK not found. Set LEXICON_ANDROID_SDK env var.")


def find_java_home():
    for cand in (
        os.environ.get("JAVA_HOME"),
        str(Path.home() / ".jdks" / "ms-21.0.10"),
    ):
        if cand and (Path(cand) / "bin" / "javac.exe").exists():
            return Path(cand)
    javac = shutil.which("javac")
    if javac:
        return Path(javac).resolve().parent.parent
    raise RuntimeError("JDK not found. Set JAVA_HOME.")


def assert_ascii(path_obj, label):
    s = str(path_obj)
    if not s.isascii():
        raise RuntimeError("{} path must be ASCII-only for native Android build tools: {}".format(label, s))


def run(cmd, cwd=None):
    print("[run]", " ".join(str(c) for c in cmd[:4]), "... ({} args)".format(len(cmd)), flush=True)
    proc = subprocess.run(
        [str(c) for c in cmd],
        cwd=str(cwd) if cwd else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    out = (proc.stdout or "").strip()
    if out:
        lines = out.splitlines()
        print("\n".join(lines[-40:]), flush=True)
    if proc.returncode != 0:
        raise RuntimeError("Command failed with exit code {}: {}".format(proc.returncode, cmd[0]))
    return out


def stage_assets(stage_assets_dir):
    root_html = PROJECT_ROOT / "index.html"
    if not root_html.is_file():
        raise RuntimeError("Missing {}. Run scripts/build_html.py first.".format(root_html))

    html = root_html.read_text(encoding="utf-8")
    bridge = BRIDGE_JS.read_text(encoding="utf-8")
    assert "</script" not in bridge.lower(), "bridge js must not contain closing script tag"

    tag = "<script>\n" + bridge + "\n</script>"
    if "<head>" in html:
        patched = html.replace("<head>", "<head>\n" + tag, 1)
    else:
        raise RuntimeError("No <head> tag found in index.html")

    if stage_assets_dir.exists():
        shutil.rmtree(stage_assets_dir)
    stage_assets_dir.mkdir(parents=True)
    (stage_assets_dir / "index.html").write_text(patched, encoding="utf-8")

    dst_assets = stage_assets_dir / "assets"
    dst_assets.mkdir(parents=True, exist_ok=True)
    for name in ("bg-night.jpg", "bg-parchment.jpg"):
        src_img = PROJECT_ROOT / "assets" / name
        if src_img.is_file():
            shutil.copy2(src_img, dst_assets / name)
        else:
            raise RuntimeError("Missing background asset {}".format(src_img))

    print("[assets] index.html + backgrounds staged ({} bytes html)".format(len(patched.encode("utf-8"))), flush=True)


def find_r8_jar(stage_root):
    version = "8.3.37"
    name = "r8-" + version + ".jar"
    candidates = [
        Path(r"D:\D_env\lexicon_apk_tools") / name,
        stage_root.parent / "lexicon_r8_cache" / name,
    ]
    for p in candidates:
        if p.is_file() and p.stat().st_size > 1000000:
            assert_ascii(p, "R8 jar")
            return p
    # Download official Google Maven artifact into ASCII cache path
    target = candidates[1]
    target.parent.mkdir(parents=True, exist_ok=True)
    assert_ascii(target, "R8 jar")
    url = "https://dl.google.com/dl/android/maven2/com/android/tools/r8/{0}/{1}".format(version, name)
    print("[r8] downloading {} -> {}".format(url, target), flush=True)
    import urllib.request
    urllib.request.urlretrieve(url, str(target))
    return target


def load_signing_config():
    cfg = {}
    if KEYSTORE_LOCAL_CFG.is_file():
        try:
            cfg = json.loads(KEYSTORE_LOCAL_CFG.read_text(encoding="utf-8")) or {}
        except Exception as e:
            raise RuntimeError("Invalid JSON in {}: {}".format(KEYSTORE_LOCAL_CFG, e))
    store_pass = os.environ.get("LEXICON_STORE_PASS") or cfg.get("storePassword") or ""
    key_pass = os.environ.get("LEXICON_KEY_PASS") or cfg.get("keyPassword") or store_pass
    alias = os.environ.get("LEXICON_KEY_ALIAS") or cfg.get("keyAlias") or "lexicon"

    if not store_pass:
        if KEYSTORE.is_file():
            raise RuntimeError(
                "Keystore exists at {} but no password is configured. "
                "Create android/keystore/keystore.local.json (see keystore.local.example.json) "
                "or set env LEXICON_STORE_PASS / LEXICON_KEY_PASS / LEXICON_KEY_ALIAS.".format(KEYSTORE)
            )
        store_pass = secrets.token_urlsafe(18)
        key_pass = store_pass
        KEYSTORE_LOCAL_CFG.parent.mkdir(parents=True, exist_ok=True)
        KEYSTORE_LOCAL_CFG.write_text(
            json.dumps({"storePassword": store_pass, "keyPassword": key_pass, "keyAlias": alias}, indent=2),
            encoding="utf-8",
        )
        print("[sign] saved new local password config to {} (gitignored)".format(KEYSTORE_LOCAL_CFG), flush=True)
    return {"storePassword": store_pass, "keyPassword": key_pass, "keyAlias": alias}


def ensure_keystore(keytool, sign_cfg):
    KEYSTORE.parent.mkdir(parents=True, exist_ok=True)
    if KEYSTORE.is_file():
        print("[sign] reusing existing keystore (keeps update signature stable)", flush=True)
        return
    run([
        keytool, "-genkeypair", "-v",
        "-keystore", KEYSTORE,
        "-storetype", "PKCS12",
        "-alias", sign_cfg["keyAlias"],
        "-keyalg", "RSA",
        "-keysize", "2048",
        "-validity", "10000",
        "-storepass", sign_cfg["storePassword"],
        "-keypass", sign_cfg["keyPassword"],
        "-dname", "CN=Lingbloom, OU=Personal, O=Personal, L=Beijing, ST=Beijing, C=CN",
    ])
    print("[sign] generated new local signing keystore (gitignored)", flush=True)


def main():
    sdk = find_sdk()
    java_home = find_java_home()
    assert_ascii(sdk, "Android SDK")
    assert_ascii(java_home, "JAVA_HOME")

    bt_dirs = sorted(
        [p for p in (sdk / "build-tools").iterdir() if (p / "aapt2.exe").is_file()],
        key=lambda p: p.name,
        reverse=True,
    )
    if not bt_dirs:
        raise RuntimeError("No build-tools found under {}".format(sdk / "build-tools"))
    bt = bt_dirs[0]

    platforms = sorted((sdk / "platforms").glob("android-*"), key=lambda p: p.name, reverse=True)
    if not platforms:
        raise RuntimeError("No platforms (android.jar) installed in SDK")
    android_jar = platforms[0] / "android.jar"

    stage_root = Path(os.environ.get("LEXICON_APK_STAGE", str(Path(tempfile.gettempdir()) / "lexicon_apk_build")))
    assert_ascii(stage_root, "STAGE")
    if stage_root.exists():
        shutil.rmtree(stage_root)
    stage_root.mkdir(parents=True)

    # Copy resources & manifest into ASCII staging dir
    stage_res = stage_root / "res"
    staged_assets = stage_root / "assets"
    stage_manifest = stage_root / "AndroidManifest.xml"
    shutil.copytree(SRC_RES, stage_res)
    shutil.copy2(MANIFEST, stage_manifest)
    stage_assets(staged_assets)

    classes_dir = stage_root / "classes"
    r_src_dir = stage_root / "r_src"
    classes_dir.mkdir(parents=True)
    r_src_dir.mkdir(parents=True)

    java = java_home / "bin" / "java.exe"
    javac = java_home / "bin" / "javac.exe"
    keytool = java_home / "bin" / "keytool.exe"
    os.environ["JAVA_HOME"] = str(java_home)
    os.environ["PATH"] = str(java_home / "bin") + os.pathsep + os.environ.get("PATH", "")

    print("[env] SDK={}".format(sdk), flush=True)
    print("[env] build-tools={}".format(bt.name), flush=True)
    print("[env] platform={}".format(platforms[0].name), flush=True)
    print("[env] JDK={}".format(java_home), flush=True)
    print("[env] STAGE={}".format(stage_root), flush=True)

    aapt2 = bt / "aapt2.exe"
    zipalign = bt / "zipalign.exe"
    res_zip = stage_root / "res.zip"
    base_apk = stage_root / "base.apk"
    aligned_apk = stage_root / "aligned.apk"

    # 1. Compile resources & link base APK (inside ASCII staging dir)
    run([aapt2, "compile", "--dir", stage_res, "-o", res_zip], cwd=stage_root)
    run([
        aapt2, "link",
        "-o", base_apk,
        "-I", android_jar,
        "--manifest", stage_manifest,
        "-A", staged_assets,
        "--java", r_src_dir,
        "--min-sdk-version", "24",
        "--target-sdk-version", "34",
        "--auto-add-overlay",
        res_zip,
    ], cwd=stage_root)

    # 2. Compile Java sources (copy into staging dir to keep javac inputs ASCII too)
    stage_java = stage_root / "src"
    shutil.copytree(SRC_JAVA, stage_java)
    r_java = r_src_dir / "com" / "lexicon" / "trainer" / "R.java"
    src_files = sorted(stage_java.rglob("*.java")) + ([r_java] if r_java.is_file() else [])
    run([
        javac, "--release", "8", "-g:lines,source", "-Xlint:-options",
        "-encoding", "UTF-8",
        "-classpath", android_jar,
        "-d", classes_dir,
    ] + src_files, cwd=stage_root)

    # 3. D8 dex compilation into dex/ dir, then add classes.dex (STORED) into base.apk.
    # Build-tools 34 bundles R8 8.2 which NPEs on JDK 21 MethodParameters(name_index=0);
    # use cached official R8 8.3.37 from Google Maven instead.
    class_files = sorted(classes_dir.rglob("*.class"))
    if not class_files:
        raise RuntimeError("javac produced no class files")
    d8_jar = find_r8_jar(stage_root)
    dex_dir = stage_root / "dex"
    dex_dir.mkdir(parents=True, exist_ok=True)
    run([
        java, "-cp", d8_jar, "com.android.tools.r8.D8",
        "--min-api", "24",
        "--lib", android_jar,
        "--output", dex_dir,
    ] + class_files, cwd=stage_root)

    dex_files = sorted(dex_dir.glob("classes*.dex"))
    if not dex_files:
        raise RuntimeError("D8 produced no dex files")
    aapt1 = bt / "aapt.exe"
    # aapt add stores entries relative to cwd (dex_dir) so names are classes.dex, classes2.dex...
    run([aapt1, "add", base_apk] + [f.name for f in dex_files], cwd=dex_dir)

    # 4. Zipalign before signing
    run([zipalign, "-f", "-p", "4", base_apk, aligned_apk], cwd=stage_root)

    # 5. Keystore & apksigner (apksigner is pure Java, handles Unicode paths fine)
    sign_cfg = load_signing_config()
    ensure_keystore(keytool, sign_cfg)
    staged_signed = stage_root / "Lingbloom.apk"
    apksigner_jar = bt / "lib" / "apksigner.jar"
    run([
        java, "-cp", apksigner_jar, "com.android.apksigner.ApkSignerTool", "sign",
        "--ks", KEYSTORE,
        "--ks-key-alias", sign_cfg["keyAlias"],
        "--ks-pass", "pass:" + sign_cfg["storePassword"],
        "--key-pass", "pass:" + sign_cfg["keyPassword"],
        "--out", staged_signed,
        aligned_apk,
    ], cwd=stage_root)

    # 6. Verify signature & alignment
    run([
        java, "-cp", apksigner_jar, "com.android.apksigner.ApkSignerTool", "verify",
        "--verbose", "--print-certs", staged_signed,
    ], cwd=stage_root)
    run([zipalign, "-c", "-p", "4", staged_signed], cwd=stage_root)

    shutil.copy2(staged_signed, OUT_APK)
    size_mb = OUT_APK.stat().st_size / (1024 * 1024)
    print("\n[OK] Signed APK ready: {} ({:.2f} MB)".format(OUT_APK, size_mb), flush=True)


if __name__ == "__main__":
    main()
