# Publish stage (§6.8 L3, L4): turns the stored image into the one that is published, as $TARGET, and runs none of it.
# Reads image.tar.gz and, for an agent with skills, the composed skills/ context, in the current directory.
# Exit codes: 8 = the image runs as root (BR1), 9 = build_failed.
docker load -i image.tar.gz >/dev/null && docker image inspect agent-image:build >/dev/null || { echo "the test stage stored no image"; exit 9; }
# An ONBUILD instruction would run in this stage, so an image that carries one is refused.
case "$(docker image inspect -f '{{json .Config.OnBuild}}' agent-image:build)" in
  null|'[]'|'') ;;
  *) echo "ADMISSION REFUSED (build_failed): the image has ONBUILD instructions"; exit 9 ;;
esac
# BR1: the image must name a user other than root. A name is looked up in the image's own passwd file, which is read, not run.
user="$(docker image inspect -f '{{.Config.User}}' agent-image:build | cut -d: -f1)"
case "$user" in
  '') uid=0 ;;
  *[!0-9]*)
    id="$(docker create agent-image:build none)" || exit 9
    uid="$(docker cp "$id:/etc/passwd" - 2>/dev/null | tar -xO 2>/dev/null | awk -F: -v u="$user" '$1 == u { print $3; exit }')"
    docker rm "$id" >/dev/null ;;
  *) uid="$user" ;;
esac
case "$uid" in ''|*[!0-9]*) uid=0 ;; esac
if [ "$uid" -eq 0 ]; then echo "ADMISSION REFUSED (root_image): the image runs as root, or as a user it does not define; end the Dockerfile with USER <another user>"; exit 8; fi
if [ ! -d skills ]; then mkdir skills && printf 'ARG BASE\nFROM $BASE\n' > skills/Dockerfile; fi
docker build --network none --label "org.opencontainers.image.revision=$GIT_COMMIT" --label "org.opencontainers.image.source=$REPO_URL" \
  --build-arg BASE=agent-image:build -t "$TARGET" skills || exit 9
