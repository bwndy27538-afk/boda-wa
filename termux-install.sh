#!/data/data/com.termux/files/usr/bin/bash
# Boda WhatsApp bridge - one-paste install for Termux.
# Fill these two values first.
OWNER_NUMBER="201147736503"
API_KEY="PUT_THE_KEY_HERE"

set -e
pkg update -y
pkg install -y nodejs-lts git
[ -d "$HOME/boda-wa" ] || git clone https://github.com/bwndy27538-afk/boda-wa "$HOME/boda-wa"
cd "$HOME/boda-wa"
npm install --omit=dev
termux-wake-lock || true
export OWNER_NUMBER API_KEY
export DATA_DIR="$HOME/boda-wa/data"
export AUTO_REPLY=true
export ALLOW_GROUPS=false
npm start
