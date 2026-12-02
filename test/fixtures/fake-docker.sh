#!/bin/sh
# A stand-in for the docker CLI. It appends each call to $FAKE_DOCKER_JSON_LOG as one JSON
# array per line (this needs `node` on the PATH), and to $FAKE_DOCKER_LOG as one line, every
# argument followed by a tab. `run` and `pull` fail, unless $FAKE_DOCKER_RUN is `ok`: then
# `run` prints a container id, `setup-id` for a run with `--user` and `work-id` otherwise,
# and `git rev-parse` prints a hash. The subcommand that $FAKE_DOCKER_FAIL names fails.
# `image inspect` fails as for a missing image, unless $FAKE_DOCKER_LABELS is set: then it prints
# that. An `exec` of the command in $FAKE_DOCKER_SLOW sleeps 5 seconds.
# `ps` lists two containers, labelled `x.a` and `y.b`, one `<id><tab><label>` line each.
if [ -n "$FAKE_DOCKER_LOG" ]; then
  { printf '%s\t' "$@"; printf '\n'; } >> "$FAKE_DOCKER_LOG"
fi
if [ -n "$FAKE_DOCKER_JSON_LOG" ]; then
  node -e 'require("fs").appendFileSync(process.env.FAKE_DOCKER_JSON_LOG, JSON.stringify(process.argv.slice(1)) + "\n")' -- "$@"
fi
if [ "$1" = "$FAKE_DOCKER_FAIL" ]; then
  echo "fake docker: $1 fails" >&2
  exit 1
fi
case "$1" in
  ps)
    printf 'id-x\tx.a\nid-y\ty.b\n'
    ;;
  run | pull)
    if [ "$1" = run ] && [ "$FAKE_DOCKER_RUN" = ok ]; then
      case " $* " in
        *' --user '*) echo setup-id ;;
        *) echo work-id ;;
      esac
      exit 0
    fi
    echo "fake docker: $1 fails" >&2
    exit 1
    ;;
  image)
    # `image inspect` prints $FAKE_DOCKER_LABELS (a JSON object) when it is set, and otherwise
    # fails as docker does for an image that does not exist.
    if [ "$2" = inspect ] && [ -n "${FAKE_DOCKER_LABELS+x}" ]; then
      printf '%s\n' "$FAKE_DOCKER_LABELS"
      exit 0
    fi
    echo "Error: No such image: $*" >&2
    exit 1
    ;;
  exec)
    # An `exec` of the command that $FAKE_DOCKER_SLOW names sleeps 5 seconds first.
    if [ -n "$FAKE_DOCKER_SLOW" ]; then
      case " $* " in
        *" $FAKE_DOCKER_SLOW "*) exec sleep 5 ;;
      esac
    fi
    case " $* " in
      *' rev-parse '*) echo base123 ;;
    esac
    ;;
esac
exit 0
