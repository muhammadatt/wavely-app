#!/bin/bash
# condition-tts.sh RAW_DIR OUT_ROOT — rebuilds the dry sources that come from
# clean ElevenLabs takes (RAW_DIR/<slug>__<id>.mp3) by putting each page's
# problem back (hum, a dull top, a boxy low-mid, a nasal ring, a thin bottom,
# sibilance) and setting the level its brief asks for.
# Output: OUT_ROOT/<slug>/<id>.wav, 24-bit 44.1 kHz mono.
#
# ⚠ ONLY THE CLIPS LISTED HERE. Every other source is the owner's own file, an
# ElevenLabs Music take or was built by hand; README.md lists them. Running this
# into marketing/samples never touches those.
set -e
RAW=$1; OUT=$2
HERE=$(cd "$(dirname "$0")" && pwd)
# True peak of the float file. ⚠ NOT volumedetect's max_volume, which stops at
# 0 dB: a boost that pushes a take over full scale read as 0 and landed hot.
peak() { ffmpeg -hide_banner -nostats -i "$1" -af astats=measure_overall=Peak_level:measure_perchannel=0 -f null - 2>&1 | sed -n 's/.*Peak level dB: \(.*\)/\1/p' | tail -1; }
rms()  { ffmpeg -hide_banner -nostats -i "$1" -af volumedetect -f null - 2>&1 | sed -n 's/.*mean_volume: \(.*\) dB/\1/p'; }
src()  { [ -f "$RAW/$1.wav" ] && echo "$RAW/$1.wav" || echo "$RAW/$1.mp3"; }
level() { # tmp.wav out.wav mode target
  local cur; if [ "$3" = peak ]; then cur=$(peak "$1"); else cur=$(rms "$1"); fi
  mkdir -p "$(dirname "$2")"
  ffmpeg -hide_banner -loglevel error -y -i "$1" -af "volume=$(echo "$4 - ($cur)" | bc -l)dB" -c:a pcm_s24le "$2"
  rm "$1"
  echo "${2#$OUT/}: peak $(peak "$2") rms $(rms "$2")"
}
one() { # name filter mode target
  local name=$1 af=$2 slug=${1%%__*} id=${1##*__} tmp=$OUT/.tmp_$1.wav
  mkdir -p "$OUT"
  ffmpeg -hide_banner -loglevel error -y -i "$(src "$name")" ${af:+-af "$af"} -ac 1 -ar 44100 -c:a pcm_f32le "$tmp"
  level "$tmp" "$OUT/$slug/$id.wav" "$3" "$4"
}
sib() { # name target — the clean take with only its S / SH sounds lifted (sib-boost.mjs)
  local name=$1 slug=${1%%__*} id=${1##*__} f32=$OUT/.tmp_$1.f32
  mkdir -p "$OUT"
  ffmpeg -hide_banner -loglevel error -y -i "$(src "$name")" -ac 1 -ar 44100 -f f32le "$f32"
  node "$HERE/sib-boost.mjs" "$f32" "$f32.out" 8 >/dev/null
  ffmpeg -hide_banner -loglevel error -y -f f32le -ar 44100 -ac 1 -i "$f32.out" -c:a pcm_f32le "$OUT/.tmp_$name.wav"
  rm "$f32" "$f32.out"
  level "$OUT/.tmp_$name.wav" "$OUT/$slug/$id.wav" peak "$2"
}
one peak-normalize__quiet         ""                                                          peak -18
one loudness-normalize__audiobook ""                                                          rms  -28
one soft-clipper__narration       ""                                                          peak -1
one saturation-workbench__voice   ""                                                          peak -3
one phatass__voice                "highpass=f=160:p=2,highpass=f=160:p=2"                     peak -3
one eq__voice                     "equalizer=f=280:t=q:w=1:g=6,equalizer=f=500:t=q:w=1.5:g=3" peak -3
one hi-freq-limiter__bright       "highshelf=f=5000:g=6"                                      peak -2
one reso-tame__voice              "equalizer=f=2600:t=q:w=4:g=9"                              peak -3
sib de-esser__narration -3
sib de-esser__male      -3
# Hum: the clean take plus a 60 Hz buzz with harmonics, well under the voice.
HUM="aevalsrc='0.025*sin(2*PI*60*t)+0.015*sin(2*PI*120*t)+0.010*sin(2*PI*180*t)+0.005*sin(2*PI*300*t)':s=44100"
ffmpeg -hide_banner -loglevel error -y -i "$RAW/hum-remover__voice.mp3" -f lavfi -i "$HUM" \
  -filter_complex "[0:a]aresample=44100,aformat=channel_layouts=mono[v];[v][1:a]amix=inputs=2:duration=first:normalize=0" -c:a pcm_f32le "$RAW/hum-remover__voice.wav"
one hum-remover__voice "" peak -3
