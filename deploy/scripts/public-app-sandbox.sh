#!/bin/sh
# Start one public app in its app sandbox (change public-apps, design.md, D2 and D3).
#
#   public-app-sandbox.sh --uid <number> --app-dir <folder> --bridge <file> -- <command> [args...]
#   public-app-sandbox.sh --self-test --bridge <file>
#
# The public app service runs this script as root. The script has two parts.
#
# The outer part (root) sets the low priority and the limits, changes to the Linux user of the public
# app with "no new privileges", and makes a user, network, mount, and process namespace.
#
# The inner part runs as user 0 of the user namespace, which is the Linux user of the public app on
# the box. It brings the loopback interface up, builds the file view, changes the root to the file
# view, checks that the old root is gone, starts the bridge, drops each capability, and runs the
# command. The file view holds the system folders of the image (read only), the parts `app`, `data`,
# and `run` of the folder of the public app, a `tmpfs` at /tmp, and a `proc` of the process namespace.
#
# The script stops at the first step that fails and does not run the command then. Exit code 70 means
# that the app sandbox could not be built. Without this rule, a host that refuses one step, for
# example the `proc` mount, would leave the old root in the file view, and the public app would see
# the whole box (design.md, section "Context").
#
# `--self-test` builds a whole app sandbox for a test user in a temp folder and runs a check in it.
# The public app service uses it at its start to learn whether the host allows an app sandbox (D10).
set -eu

PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH

SELF_TEST_UID=19999
SANDBOX_FAILED=70

fail() {
  echo "public-app-sandbox: $*" >&2
  exit "$SANDBOX_FAILED"
}

# ---- inner part: user 0 of the new user namespace ----
#
# `set -e` does not stop a function that is called before `||`, so each function below joins its
# commands with `&&` or ends a failed command with `return 1`, and each caller ends with `|| fail`.

bind_dir_ro() {
  # A read-only view of a folder of the image.
  mkdir -p "$2" && mount --rbind "$1" "$2" && mount -o remount,bind,ro "$2"
}

build_file_view() {
  new="$1"
  app_dir="$2"
  bridge="$3"

  mount -t tmpfs -o size=8m,mode=755 tmpfs "$new" || return 1
  mkdir -p "$new/etc" "$new/srv/app" "$new/srv/data" "$new/run/joshu" "$new/tmp" "$new/proc" "$new/dev" "$new/old" "$new/opt/joshu" || return 1

  bind_dir_ro /usr "$new/usr" || return 1
  for d in bin sbin lib lib32 lib64 libx32; do
    if [ -L "/$d" ]; then
      ln -s "$(readlink "/$d")" "$new/$d" || return 1
    elif [ -d "/$d" ]; then
      bind_dir_ro "/$d" "$new/$d" || return 1
    fi
  done

  # /etc: only what a program needs to run. No file of the box with a secret is under these names.
  for d in ssl ca-certificates alternatives ld.so.conf.d; do
    if [ -d "/etc/$d" ]; then bind_dir_ro "/etc/$d" "$new/etc/$d" || return 1; fi
  done
  for f in ld.so.cache ld.so.conf localtime mime.types; do
    if [ -e "/etc/$f" ]; then cp -L "/etc/$f" "$new/etc/$f" || return 1; fi
  done
  printf 'app:x:0:0:app:/tmp:/bin/sh\nnobody:x:65534:65534:nobody:/:/usr/sbin/nologin\n' > "$new/etc/passwd" || return 1
  printf 'app:x:0:\nnogroup:x:65534:\n' > "$new/etc/group" || return 1
  printf '127.0.0.1 localhost\n' > "$new/etc/hosts" || return 1
  printf '# A public app has no name server. It calls other services through HTTP_PROXY and HTTPS_PROXY.\n' > "$new/etc/resolv.conf" || return 1

  mount --bind "$app_dir/app" "$new/srv/app" || return 1
  mount --bind "$app_dir/data" "$new/srv/data" || return 1
  mount --bind "$app_dir/run" "$new/run/joshu" || return 1
  cp "$bridge" "$new/opt/joshu/public-app-bridge.py" || return 1

  mount -t tmpfs -o size=64m,mode=1777 tmpfs "$new/tmp" || return 1
  mount -t proc proc "$new/proc" || return 1
  for n in null zero random urandom; do
    : > "$new/dev/$n" || return 1
    mount --bind "/dev/$n" "$new/dev/$n" || return 1
  done
}

old_root_is_gone() {
  # No folder /old, and no mount at /old or under it.
  [ ! -e /old ] || return 1
  if awk '$5 == "/old" || index($5, "/old/") == 1 { found = 1 } END { exit found ? 0 : 1 }' /proc/self/mountinfo; then
    return 1
  fi
}

enter_file_view() {
  # The shell reads this whole function before it runs it, so the script file is not needed after
  # the change of the root.
  cd "$1" && pivot_root . old && cd / && umount -l /old && rmdir /old && old_root_is_gone && mount -o remount,ro /
}

inner() {
  app_dir="$1"
  bridge="$2"
  shift 2
  new=/mnt
  [ -d "$new" ] || fail "the image has no folder $new"

  ip link set lo up || fail "step failed: loopback interface"
  build_file_view "$new" "$app_dir" "$bridge" || fail "step failed: file view"
  enter_file_view "$new" || fail "step failed: change of the root"
  # One more check after the change of the root, before any code of the public app runs.
  old_root_is_gone || fail "step failed: the old root is still in the file view"
  cd /srv/app || fail "step failed: folder of the public app"

  # Each capability goes before the code of the public app runs, also for the bridge.
  setpriv --bounding-set -all --inh-caps -all \
    python3 /opt/joshu/public-app-bridge.py /run/joshu/in.sock "${PORT:-8080}" 3128 /run/joshu/out.sock < /dev/null &
  exec setpriv --bounding-set -all --inh-caps -all -- "$@" < /dev/null
}

# ---- outer part: root on the box ----

enter_sandbox() {
  uid="$1"
  app_dir="$2"
  bridge="$3"
  shift 3
  # `exec` keeps one process for the public app service to watch. `--kill-child` ends each process
  # of the process namespace when this process ends.
  exec nice -n 10 prlimit --nofile=4096:4096 --nproc=512:512 \
    setpriv --reuid="$uid" --regid="$uid" --clear-groups --no-new-privs \
    unshare --user --map-root-user --net --mount --pid --fork --kill-child \
    sh "$0" --inner "$app_dir" "$bridge" "$@"
}

self_test() {
  bridge="$1"
  dir="$(mktemp -d /tmp/joshu-public-app-test.XXXXXX)"
  mkdir -p "$dir/app" "$dir/data" "$dir/run"
  chown -R "$SELF_TEST_UID:$SELF_TEST_UID" "$dir"
  chmod 700 "$dir"
  status=0
  # The check runs inside the app sandbox: the old root and the data of the box are not in the file
  # view, and no capability is left.
  (enter_sandbox "$SELF_TEST_UID" "$dir" "$bridge" sh -c \
    'test ! -e /old && test ! -e /data && test ! -e /etc/joshu && test -d /srv/app && grep -q "^CapEff:[[:space:]]*0000000000000000$" /proc/self/status') || status=$?
  rm -rf "${dir:?}"
  if [ "$status" -ne 0 ]; then
    echo "public-app-sandbox: self test failed with exit code $status" >&2
    exit "$SANDBOX_FAILED"
  fi
  echo "public-app-sandbox: self test passed"
}

if [ "${1:-}" = "--inner" ]; then
  shift
  inner "$@"
fi

uid=""
app_dir=""
bridge=""
test_mode=0
while [ $# -gt 0 ]; do
  case "$1" in
    --uid) uid="$2"; shift 2 ;;
    --app-dir) app_dir="$2"; shift 2 ;;
    --bridge) bridge="$2"; shift 2 ;;
    --self-test) test_mode=1; shift ;;
    --) shift; break ;;
    *) fail "unknown argument: $1" ;;
  esac
done

[ "$(id -u)" = 0 ] || fail "the outer part must run as root"
[ -r "$bridge" ] || fail "no bridge script at '$bridge'"
for tool in nice prlimit setpriv unshare ip mount pivot_root python3; do
  command -v "$tool" > /dev/null 2>&1 || fail "the image has no '$tool'"
done

if [ "$test_mode" = 1 ]; then
  self_test "$bridge"
  exit 0
fi

case "$uid" in
  '' | *[!0-9]*) fail "--uid must be a number" ;;
esac
[ "$uid" -ge 20000 ] || fail "--uid must be 20000 or more"
[ -d "$app_dir/app" ] && [ -d "$app_dir/data" ] && [ -d "$app_dir/run" ] || fail "'$app_dir' has no parts app, data, and run"
[ $# -gt 0 ] || fail "no command"

enter_sandbox "$uid" "$app_dir" "$bridge" "$@"
