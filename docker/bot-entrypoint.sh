#!/bin/sh
# Headless Chromium only decodes remote WebRTC audio when the machine has a playback device.
# A null PulseAudio sink is that device. Failure here must not stop the bot from starting.
set -e
if [ -z "$XDG_RUNTIME_DIR" ]; then
  export XDG_RUNTIME_DIR=/tmp/runtime-pwuser
fi
mkdir -p "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR" 2>/dev/null || true
if command -v pulseaudio >/dev/null 2>&1; then
  pulseaudio --start --exit-idle-time=-1 --log-target=stderr || true
  pactl load-module module-null-sink sink_name=openmeetings sink_properties=device.description=OpenMeetings >/dev/null 2>&1 || true
  pactl set-default-sink openmeetings >/dev/null 2>&1 || true
fi
exec "$@"
