#!/bin/bash
# Convert each Playwright test video to a GIF (10 fps, 960 px wide, <= 20 s, <= 3 MB): TC-<id>.gif
cd /workspace/id37b/e2e || exit 1
rm -rf gif && mkdir -p gif
for d in test-output/*/; do
  v="$d/video.webm"; [ -f "$v" ] || continue
  id=$(basename "$d" | grep -oE 'TC-[A-Z0-9]+-[0-9]+' | head -1)
  [ -n "$id" ] || continue
  dur=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$v" | cut -d. -f1)
  ss=0; [ "${dur:-0}" -gt 20 ] && ss=$((dur - 20))
  for w in 960 720 560 480; do
    ffmpeg -v error -y -ss "$ss" -t 20 -i "$v" -vf "fps=10,scale=$w:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=bayer" "gif/$id.gif"
    [ "$(stat -c %s "gif/$id.gif")" -le 3145728 ] && break
  done
  echo "$id ${dur}s $(stat -c %s "gif/$id.gif")"
done
ls gif | wc -l; du -sh gif
