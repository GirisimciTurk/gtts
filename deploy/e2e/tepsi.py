#!/usr/bin/env python3
"""Tepsi uygulamasının yerine ajanın yerel kanalına bağlanır (gece uçtan uca testi).

  tepsi.py SOKET api YÖNTEM YOL [GÖVDE_JSON]      sunucu çağrısı (Request::Api)
  tepsi.py SOKET ek SORGU DOSYA_ADI DOSYA          ek yükleme (Request::Ek, tek parça)
  tepsi.py SOKET durum                             ajanın bağlantıda gönderdiği durum (Message::Durum)

Çıktı: {"durum": ..., "govde": ...}; durum için Status nesnesi. Protokol: gtts-agent-core/src/ipc.rs (satır başına bir JSON).
"""
import base64
import json
import socket
import sys

PROTOKOL = 2


def main() -> None:
    soket, tur, *arg = sys.argv[1:]
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(60)
    s.connect(soket)
    f = s.makefile("rwb")

    def yaz(m: dict) -> None:
        f.write(json.dumps(m).encode() + b"\n")
        f.flush()

    yaz({"tur": "MERHABA", "surum": PROTOKOL})
    if tur == "api":
        yontem, yol, *govde = arg
        yaz({"tur": "API", "id": 1, "method": yontem, "path": yol, "govde": json.loads(govde[0]) if govde else None})
    elif tur == "durum":
        pass
    elif tur == "ek":
        sorgu, ad, yol = arg
        with open(yol, "rb") as d:
            veri = base64.b64encode(d.read()).decode()
        yaz({"tur": "EK", "id": 1, "sorgu": sorgu, "dosya_adi": ad, "parca": 0, "son": True, "veri": veri})
    else:
        sys.exit(f"bilinmeyen tür: {tur}")

    for satir in f:
        m = json.loads(satir)
        if tur == "durum" and m.get("tur") == "DURUM":
            print(json.dumps({k: v for k, v in m.items() if k != "tur"}, ensure_ascii=False))
            return
        if m.get("tur") == "API_YANIT" and m.get("id") == 1:
            print(json.dumps({"durum": m["durum"], "govde": m["govde"]}, ensure_ascii=False))
            return
    sys.exit("ajan yanıt vermeden kanalı kapattı")


if __name__ == "__main__":
    main()
