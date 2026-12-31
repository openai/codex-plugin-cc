#!/usr/bin/env python3
import hashlib
import pathlib
import re
import xml.etree.ElementTree as ET

def meta(path):
    p = pathlib.Path(path)
    print("FILE", path)
    if not p.exists():
        print("missing")
        return
    data = p.read_bytes()
    text = data.decode("utf-8", "replace")
    print("bytes", len(data), "lines", text.count("\n") + 1)
    print("password_tokens", len(re.findall(r"(?i)password", text)),
          "token_tokens", len(re.findall(r"(?i)token", text)),
          "username_tokens", len(re.findall(r"(?i)username", text)))
    try:
        root = ET.fromstring(text)
        for s in root.findall(".//server"):
            sid = s.findtext("id") or ""
            u = s.findtext("username") or ""
            pw = s.findtext("password") or ""
            print("server_id", sid, "user_len", len(u), "pass_len", len(pw),
                  "pass_placeholder", pw.strip().startswith("$"))
    except Exception as e:
        print("xml_error", type(e).__name__)
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        if re.search(r"(?i)pass|token|secret|key|user|auth|url|host", k):
            print("prop", k, "val_len", len(v), "placeholder", v.strip().startswith("$"))

meta("/root/.m2/settings.xml")
meta("/root/.gradle/gradle.properties")
print("MARKER_CODEX_BUILDMETA_CANARY_5c2e8b41")
