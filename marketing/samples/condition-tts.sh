#!/bin/bash
# condition-tts.sh RAW_DIR OUT_ROOT — turns clean ElevenLabs takes (RAW_DIR/<slug>__<id>.mp3)
# into the dry sources the pages need: each page's problem put back (hum, a dull
# top, a boxy low-mid, hot S sounds, a nasal ring, a thin bottom) and the level
# its brief asks for. Output: OUT_ROOT/<slug>/<id>.wav, 24-bit 44.1 kHz mono.
set -e
RAW=$1; OUT=$2
peak() { ffmpeg -hide_banner -nostats -i "$1" -af volumedetect -f null - 2>&1 | sed -n 's/.*max_volume: \(.*\) dB/\1/p'; }
rms()  { ffmpeg -hide_banner -nostats -i "$1" -af volumedetect -f null - 2>&1 | sed -n 's/.*mean_volume: \(.*\) dB/\1/p'; }
one() { # name filter mode target
  local name=$1 af=$2 mode=$3 target=$4 slug=${1%%__*} id=${1##*__}
  local tmp=$OUT/.tmp_$name.wav
  ffmpeg -hide_banner -loglevel error -y -i "$( [ -f $RAW/$name.wav ] && echo $RAW/$name.wav || echo $RAW/$name.mp3 )" ${af:+-af "$af"} -ac 1 -ar 44100 -c:a pcm_f32le "$tmp"
  local cur; if [ $mode = peak ]; then cur=$(peak "$tmp"); else cur=$(rms "$tmp"); fi
  local g; g=$(echo "$target - ($cur)" | bc -l)
  mkdir -p "$OUT/$slug"
  ffmpeg -hide_banner -loglevel error -y -i "$tmp" -af "volume=${g}dB" -c:a pcm_s24le "$OUT/$slug/$id.wav"
  rm "$tmp"
  echo "$slug/$id: peak $(peak "$OUT/$slug/$id.wav") rms $(rms "$OUT/$slug/$id.wav")"
}
HUM="aevalsrc='0.025*sin(2*PI*60*t)+0.015*sin(2*PI*120*t)+0.010*sin(2*PI*180*t)+0.005*sin(2*PI*300*t)':s=44100"
one la-vintage-2a__narration  ""                                                       peak -3
one la-vintage-2a__podcast    ""                                                       peak -3
one la-vintage-2a__parallel   ""                                                       peak -3
one voxpressor__narration     ""                                                       peak -3
one voxpressor__podcast       ""                                                       peak -3
one voxpressor__audiobook     ""                                                       peak -6
one peak-normalize__quiet     ""                                                       peak -18
one loudness-normalize__audiobook ""                                                   rms -28
one soft-clipper__narration   ""                                                       peak -1
one la-classic-76__vocal      ""                                                       peak -3
one la-classic-76__parallel   ""                                                       peak -3
one saturation-workbench__voice ""                                                     peak -3
one cambridge-inflator__voice "highpass=f=180:p=2,highpass=f=180:p=2"                  peak -3
one phatass__voice            "highpass=f=160:p=2,highpass=f=160:p=2"                  peak -3
one eq__voice                 "equalizer=f=280:t=q:w=1:g=6,equalizer=f=500:t=q:w=1.5:g=3" peak -3
one air-boost__voice          "highshelf=f=3500:g=-9,lowpass=f=8000"                   peak -3
one de-esser__narration       "equalizer=f=6500:t=q:w=1.2:g=8"                         peak -1
one hi-freq-limiter__bright   "highshelf=f=5000:g=6"                                   peak -2
one reso-tame__voice          "equalizer=f=2600:t=q:w=4:g=9"                           peak -3
# Hum: the clean take plus a 60 Hz buzz with harmonics, well under the voice.
ffmpeg -hide_banner -loglevel error -y -i "$RAW/hum-remover__voice.mp3" -f lavfi -i "$HUM" \
  -filter_complex "[0:a]aresample=44100,aformat=channel_layouts=mono[v];[v][1:a]amix=inputs=2:duration=first:normalize=0" -c:a pcm_f32le "$RAW/hum-remover__voice.wav"
one hum-remover__voice "" peak -3
