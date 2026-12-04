#!/bin/sh
# Copies the built Social Tunnel.app to ~/Applications, replacing an older copy (criteria 80, 81).
# A loaded login start is registered again, because macOS refuses the swapped app otherwise.
# SOCIAL_TUNNEL_BUNDLE overrides the bundle to copy, SOCIAL_TUNNEL_LAUNCHCTL the launchctl (tests).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
src=${SOCIAL_TUNNEL_BUNDLE:-$here/../src-tauri/target/release/bundle/macos/Social Tunnel.app}
apps=$HOME/Applications
name='Social Tunnel.app'

if [ ! -x "$src/Contents/MacOS/social-tunnel-app" ] || [ ! -x "$src/Contents/MacOS/social-tunnel" ]; then
  echo "No built bundle at $src. Run: cd app && bunx tauri build --bundles app" >&2
  exit 1
fi
[ ! -L "$apps" ] || { echo "Refusing to install through a symlink." >&2; exit 1; }
/bin/mkdir -p "$apps"
apps=$(cd "$apps" && pwd -P)
dest=$apps/$name

# Lock the directory inode, not a removable lockfile. Hold it through rollback and cleanup.
exec 9<"$apps"
if ! /usr/bin/lockf -s -t 0 9; then
  echo "Another install is in progress, or the install directory could not be locked." >&2
  exit 1
fi

check_destination() {
  if [ -L "$dest" ] || { [ -e "$dest" ] && [ ! -d "$dest" ]; }; then
    echo "Refusing to replace a symlink or non-directory." >&2
    exit 1
  fi
  exe=$dest/Contents/MacOS/social-tunnel-app
  [ -e "$exe" ] || return 0
  # lsof resolves a named file by device/inode; txt selects mapped program text, not argv.
  if result=$(/usr/sbin/lsof +w -nP -a -d txt -Fp -- "$exe" 2>&1); then
    echo "Quit Social Tunnel first."
    exit 1
  else
    status=$?
    if [ "$status" -ne 1 ] || [ -n "$result" ]; then
      echo "Could not verify that social-tunnel is closed." >&2
      exit 1
    fi
  fi
}

check_destination
if [ -d "$dest" ] && [ "$(cd "$src" && pwd -P)" = "$dest" ]; then
  echo "The built bundle is already at the install destination." >&2
  exit 1
fi

stage=$(/usr/bin/mktemp -d "$apps/.social-tunnel.XXXXXXXX")
backup=$stage/old/$name
staged=$stage/new/$name
installed=no
publish() {
  # Move to the parent, never into an existing bundle. -n can exit 0 without moving.
  /bin/mv -hn "$1" "$apps/" && [ ! -e "$1" ]
}
cleanup() {
  if [ "$installed" = no ] && [ -e "$backup" ]; then
    if [ -e "$dest" ] || [ -L "$dest" ] || ! publish "$backup"; then
      echo "Could not restore the previous bundle; it remains at $backup." >&2
      return 1
    fi
  fi
  /bin/rm -rf "$stage"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
/bin/mkdir "$stage/new" "$stage/old"
/usr/bin/ditto "$src" "$staged"

# Catch a launch during staging. The OS launcher does not take the installer lock.
check_destination
if [ -d "$dest" ]; then /bin/mv -h "$dest" "$stage/old/"; fi
publish "$staged"
installed=yes
echo "Installed $dest"

# launchd keeps the code identity it saw when the job was loaded and kills the new app at launch
# ("Launch Constraint Violation"). A job that is not loaded reads the new app at the next login.
label=tech.antoniofulg.social-tunnel.tray
plist=$HOME/Library/LaunchAgents/$label.plist
launchctl=${SOCIAL_TUNNEL_LAUNCHCTL:-/bin/launchctl}
domain=gui/$(/usr/bin/id -u)
loaded() { "$launchctl" print "$domain/$label" >/dev/null 2>&1; }
if [ -f "$plist" ] && loaded; then
  "$launchctl" bootout "$domain/$label" || :
  # bootout returns before launchd has dropped the job, and bootstrap fails until it has.
  tries=0
  while loaded && [ "$tries" -lt 20 ]; do
    /bin/sleep 0.5
    tries=$((tries + 1))
  done
  if ! "$launchctl" bootstrap "$domain" "$plist"; then
    echo "The app is installed, but its login start could not be registered again. Run:" >&2
    echo "  launchctl bootout $domain/$label" >&2
    echo "  launchctl bootstrap $domain \"$plist\"" >&2
    exit 1
  fi
  echo "Registered the login start again. Social Tunnel is opening."
fi
