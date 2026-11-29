#!/usr/bin/env bash
# Put `bion` on PATH for Git Bash, cmd and PowerShell: copy scripts/bion + scripts/bion.cmd to ~/bin.
set -e
D="${1:-$HOME/bin}"
mkdir -p "$D"
cp "$(dirname "$0")/bion" "$(dirname "$0")/bion.cmd" "$D/"
chmod +x "$D/bion"
echo "installed bion + bion.cmd to $D"
