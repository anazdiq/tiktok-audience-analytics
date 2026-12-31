#!/usr/bin/env bash
set -euo pipefail

# Run as a normal user. Administrative access is used for system installation.
if [ "$(id -u)" -eq 0 ]; then
  echo "Jalankan sebagai pengguna biasa, bukan dengan sudo bash."
  exit 1
fi

case "$(uname -m):$(getconf LONG_BIT)" in
  x86_64:64) arch=x64 ;;
  aarch64:64) arch=arm64 ;;
  armv7l:32|armv8l:32) arch=armv7l ;;
  *)
    echo "Arsitektur ini tidak didukung oleh skrip Node.js 22."
    echo "Terdeteksi $(uname -m), $(getconf LONG_BIT)-bit."
    exit 1
    ;;
esac

if ! command -v sudo >/dev/null; then
  echo "Sudo diperlukan untuk instalasi sistem."
  exit 1
fi

if ! command -v git >/dev/null || ! command -v curl >/dev/null ||
   ! command -v xz >/dev/null || ! command -v tar >/dev/null ||
   ! command -v sha256sum >/dev/null; then
  if command -v apt-get >/dev/null; then
    sudo apt-get update
    sudo apt-get install git curl xz-utils tar coreutils ca-certificates
  elif command -v dnf >/dev/null; then
    sudo dnf install git curl xz tar coreutils ca-certificates
  elif command -v pacman >/dev/null; then
    sudo pacman -S --needed git curl xz tar coreutils ca-certificates
  elif command -v zypper >/dev/null; then
    sudo zypper install git curl xz tar coreutils ca-certificates
  else
    echo "Pasang git, curl, xz, tar, coreutils dan sertifikat CA melalui pengelola paket distro."
    exit 1
  fi
fi

if command -v node >/dev/null && command -v npm >/dev/null &&
   node -e 'const [a,b] = process.versions.node.split(".").map(Number); if (a < 22 || (a === 22 && b < 13)) process.exit(1); require("node:sqlite")' >/dev/null 2>&1; then
  echo "Menggunakan Node.js dan npm yang sudah terpasang."
else
  base_dir=/opt/tiktok-nodejs
  if ! [ -x "$base_dir/current/bin/node" ] ||
     ! "$base_dir/current/bin/node" -e 'if (process.versions.node.split(".")[0] !== "22" || Number(process.versions.node.split(".")[1]) < 13) process.exit(1); require("node:sqlite")' >/dev/null 2>&1; then
    tmp=$(mktemp -d)
    trap 'rm -rf -- "$tmp"' EXIT
    url=https://nodejs.org/dist/latest-v22.x
    curl -fsSL "$url/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
    archive=$(awk -v arch="$arch" '$2 ~ ("^node-v22[.][0-9]+[.][0-9]+-linux-" arch "[.]tar[.]xz$") { print $2; exit }' "$tmp/SHASUMS256.txt")
    if [ -z "$archive" ]; then
      echo "Paket resmi Node.js 22 untuk arsitektur ini tidak ditemukan."
      exit 1
    fi
    curl -fsSL "$url/$archive" -o "$tmp/$archive"
    (cd "$tmp"; awk -v name="$archive" '$2 == name { print; exit }' SHASUMS256.txt | sha256sum -c -)
    tar -xJf "$tmp/$archive" -C "$tmp"
    folder=${archive%.tar.xz}
    if ! "$tmp/$folder/bin/node" -e 'require("node:sqlite")'; then
      echo "Node.js tidak cocok dengan pustaka sistem Linux ini."
      exit 1
    fi
    sudo mkdir -p "$base_dir"
    if [ ! -e "$base_dir/$folder" ]; then
      sudo cp -a "$tmp/$folder" "$base_dir/$folder"
    fi
    sudo ln -sfn "$base_dir/$folder" "$base_dir/current"
  fi

  printf '%s\n' 'export PATH="/opt/tiktok-nodejs/current/bin:$PATH"' |
    sudo tee /etc/profile.d/tiktok-nodejs.sh >/dev/null
  export PATH="$base_dir/current/bin:$PATH"
fi
node --version
npm --version

project="$HOME/tiktok-audience-analytics"
if [ ! -e "$project" ]; then
  git clone https://github.com/anazdiq/tiktok-audience-analytics.git "$project"
elif [ ! -d "$project/.git" ]; then
  echo "Folder $project sudah ada dan bukan repositori Git."
  exit 1
fi
cd "$project"
if [ ! -d node_modules ] || ! cmp -s package-lock.json node_modules/.setup-package-lock.json; then
  npm ci
  cp package-lock.json node_modules/.setup-package-lock.json
fi
exec npm run terminal
