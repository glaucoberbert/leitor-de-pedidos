#!/usr/bin/env bash
# Roda DEPOIS de "npx cap add android": coloca no projeto Android o que é nosso
# (Firebase, sons, ícones e ajustes do manifesto). Tudo aqui é repetível: pode rodar de novo sem estragar.
set -euo pipefail
cd "$(dirname "$0")"
RES=android/app/src/main/res
MAN=android/app/src/main/AndroidManifest.xml

# 1) Firebase: sem este arquivo o app não recebe avisos
cp google-services.json android/app/google-services.json

# 2) Sons dos dois canais (o nome do arquivo, sem .ogg, é o "sound" do createChannel no empresa.js)
mkdir -p "$RES/raw"
cp sons/*.ogg "$RES/raw/"

# 3) Ícone do aplicativo e ícone pequeno da barra de notificações
cp -r extra-res/. "$RES/"
mkdir -p "$RES/values" "$RES/mipmap-anydpi-v26"
cat > "$RES/values/motogiro_cores.xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="motogiro_fundo">#0F1217</color>
    <color name="motogiro_amarelo">#FFB300</color>
</resources>
XML
for nome in ic_launcher ic_launcher_round; do
cat > "$RES/mipmap-anydpi-v26/$nome.xml" <<'XML'
<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/motogiro_fundo"/>
    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>
</adaptive-icon>
XML
done

# 4) Manifesto: ícone/cor/canal padrão dos avisos + permissão de notificar (Android 13+)
python3 - "$MAN" <<'PY'
import sys
caminho = sys.argv[1]
t = open(caminho, encoding="utf-8").read()
meta = '''
        <meta-data android:name="com.google.firebase.messaging.default_notification_icon" android:resource="@drawable/ic_stat_motogiro" />
        <meta-data android:name="com.google.firebase.messaging.default_notification_color" android:resource="@color/motogiro_amarelo" />
        <meta-data android:name="com.google.firebase.messaging.default_notification_channel_id" android:value="entrega_v1" />
'''
if "default_notification_icon" not in t:
    assert "</application>" in t, "manifesto sem </application>"
    t = t.replace("</application>", meta + "    </application>", 1)
if "POST_NOTIFICATIONS" not in t:
    t = t.replace("</manifest>", '    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />\n</manifest>', 1)
open(caminho, "w", encoding="utf-8").write(t)
print("manifesto ajustado")
PY
echo "Projeto Android preparado."
